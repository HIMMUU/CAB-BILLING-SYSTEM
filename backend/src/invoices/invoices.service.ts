import {
  ConflictException,
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import * as path from 'path';
import * as fs from 'fs';
import { PrismaService } from '../prisma/prisma.service';
import { CreateInvoiceDto, GstType } from './dto/create-invoice.dto';
import { UpdateInvoiceDto } from './dto/update-invoice.dto';
import {
  CancelInvoiceDto,
  InvoiceDutySlipAction,
} from './dto/cancel-invoice.dto';
import {
  computeInvoiceTotals,
  computeTripSubtotal,
  mergePricingSnapshot,
  recalculateInvoiceInTx,
  syncTripFromDutySlipInTx,
} from './invoice-calc.util';
import { InvoiceStatus, TripType } from '@prisma/client';
import { TripsService } from '../trips/trips.service';
import PDFDocument from 'pdfkit';

@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tripsService: TripsService,
  ) { }

  async create(dto: CreateInvoiceDto) {
    const tripIds =
      dto.tripIds && dto.tripIds.length > 0
        ? dto.tripIds
        : dto.tripId
          ? [dto.tripId]
          : [];

    if (tripIds.length === 0) {
      throw new BadRequestException('At least one Trip ID is required');
    }

    // 1. Check if any trip is already invoiced
    const existingItems = await this.prisma.invoiceItem.findMany({
      where: { tripId: { in: tripIds } },
    });
    if (existingItems.length > 0) {
      const alreadyInvoiced = existingItems
        .map((item) => item.tripId)
        .join(', ');
      throw new ConflictException(
        `The following trip(s) have already been invoiced: ${alreadyInvoiced}`,
      );
    }

    // 2. Fetch the target closed trips
    const trips = await this.prisma.trip.findMany({
      where: { id: { in: tripIds } },
      include: {
        booking: { include: { customer: true } },
        dutySlip: true,
      },
    });

    if (trips.length !== tripIds.length) {
      throw new NotFoundException('One or more trips not found');
    }

    const billedClosedTrips = trips.filter((t) => {
      const snap = t.dutySlip?.pricingSnapshot as Record<string, unknown> | null;
      return snap?.billingState === 'BILLED_CLOSED';
    });
    if (billedClosedTrips.length > 0) {
      const slips = billedClosedTrips
        .map((t) => t.dutySlip?.dutySlipNumber || t.id)
        .join(', ');
      throw new BadRequestException(
        `Duty slip(s) marked as "Billed & Cancelled" cannot be invoiced until reopened: ${slips}`,
      );
    }

    // Verify all trips belong to the same customer!
    const customerIds = Array.from(
      new Set(trips.map((t) => t.booking.customerId)),
    );
    if (customerIds.length > 1) {
      throw new BadRequestException(
        'All selected trips must belong to the same customer',
      );
    }

    const customerId = customerIds[0];
    const customer = trips[0].booking.customer;

    // 3. Aggregate charges from all Trip records
    let baseFare = 0;
    let extraKm = 0;
    let extraHourCharges = 0;
    let toll = 0;
    let parking = 0;
    let stateTax = 0;
    let mcd = 0;
    let nightCharges = 0;
    let miscCharges = 0;

    for (const trip of trips) {
      baseFare += Number(trip.baseFareCharged || 0);
      extraKm += Number(trip.extraKmCharged || 0);
      extraHourCharges += Number(trip.extraHoursCharged || 0);
      toll += Number(trip.toll || 0);
      parking += Number(trip.parking || 0);
      stateTax += Number(trip.stateTaxCharged || 0);
      mcd += Number(trip.mcdCharged || 0);
      nightCharges += Number(trip.nightChargesCharged || 0);
      miscCharges +=
        Number(trip.driverAllowance || 0) +
        Number(trip.miscChargesCharged || trip.extraCharges || 0);
    }

    // Base fare definition per user: base cab hire charge + extra km + extra hour
    const totalBaseFare = baseFare + extraKm + extraHourCharges;
    const rawDiscount = Number(dto.discount || 0);
    // Discount is applied on base fare and capped at totalBaseFare
    const discount = Math.max(0, Math.min(rawDiscount, totalBaseFare));

    const subtotal =
      baseFare +
      extraKm +
      extraHourCharges +
      toll +
      parking +
      stateTax +
      mcd +
      nightCharges +
      miscCharges;

    // 4. Calculate Taxes based on GST Type
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: trips[0].tenantId },
    });

    const companyGst = tenant?.companyGst || '';
    const customerGst = customer.gstNumber || '';

    const getGstStateCode = (gst?: string | null) => {
      if (!gst) return '07';
      const clean = gst.trim();
      const match = clean.match(/^\d{2}/);
      return match ? match[0] : '07';
    };

    const compStateCode = getGstStateCode(companyGst);
    const custStateCode = getGstStateCode(customerGst);
    const isSameState = compStateCode === custStateCode;

    // Toll, parking and all will be extra:
    // GST taxable amount = (subtotal - discount) - (toll + parking + mcd + stateTax)
    // which equals (base fare - discount) + other taxable charges (night/driver allowances)
    const nonTaxableExtras = toll + parking + mcd + stateTax;
    const gstTaxableAmount = Math.max(
      0,
      subtotal - discount - nonTaxableExtras,
    );

    let cgstRate = 0;
    let sgstRate = 0;
    let igstRate = 0;

    const custCgst = Number(customer.cgstRate || 0);
    const custSgst = Number(customer.sgstRate || 0);
    const custIgst = Number(customer.igstRate || 0);

    if (isSameState) {
      if (custCgst > 0 || custSgst > 0) {
        cgstRate = custCgst;
        sgstRate = custSgst;
      } else {
        const gstRate = dto.gstRate ?? 5;
        cgstRate = gstRate / 2;
        sgstRate = gstRate / 2;
      }
    } else {
      if (custIgst > 0) {
        igstRate = custIgst;
      } else if (custCgst > 0 || custSgst > 0) {
        igstRate = custCgst + custSgst;
      } else {
        igstRate = dto.gstRate ?? 5;
      }
    }

    const cgstAmount = (gstTaxableAmount * cgstRate) / 100;
    const sgstAmount = (gstTaxableAmount * sgstRate) / 100;
    const igstAmount = (gstTaxableAmount * igstRate) / 100;

    const totalTax = cgstAmount + sgstAmount + igstAmount;
    const isRcm = dto.isRcm !== undefined ? !!dto.isRcm : !!customer.isRcm;
    // Total calculation: (base fare - discount) + gst + toll parking + allowances
    // Equivalent to: (subtotal - discount) + totalTax
    const totalAmount = isRcm ? subtotal - discount : subtotal - discount + totalTax;
    const dueAmount = totalAmount;

    // 5. Generate unique invoice number with tenant prefix & starting serial number
    const startNum = Number(tenant?.invoiceStartingNumber || 1001);
    const prefix =
      tenant?.invoicePrefix !== undefined ? tenant.invoicePrefix : 'INV-2026-';
    const countInvoices = await this.prisma.invoice.count({
      where: { tenantId: trips[0].tenantId },
    });
    let invoiceNumber = '';
    let isUnique = false;
    let currentInvVal = Math.max(startNum, countInvoices + startNum);
    while (!isUnique) {
      invoiceNumber = prefix
        ? `${prefix}${currentInvVal}`
        : String(currentInvVal);
      const existing = await this.prisma.invoice.findFirst({
        where: { tenantId: trips[0].tenantId, invoiceNumber },
      });
      if (!existing) {
        isUnique = true;
      } else {
        currentInvVal++;
      }
    }

    // 6. DB write in a transaction with collision retry
    let attempts = 0;
    while (attempts < 5) {
      attempts++;
      try {
        return await this.prisma.$transaction(async (tx) => {
          const invoice = await tx.invoice.create({
            data: {
              tenantId: trips[0].tenantId,
              invoiceNumber,
              customerId,
              invoiceDate: dto.invoiceDate ? new Date(dto.invoiceDate) : new Date(),
              dueDate: dto.dueDate
                ? new Date(dto.dueDate)
                : new Date(Date.now() + 15 * 24 * 60 * 60 * 1000), // Default 15 days due
              status: InvoiceStatus.UNPAID,
              baseFare,
              extraKmCharges: extraKm,
              extraHourCharges,
              discount,
              toll,
              parking,
              stateTax,
              mcd,
              nightCharges,
              miscCharges,
              subtotal,
              cgstRate,
              cgstAmount,
              sgstRate,
              sgstAmount,
              igstRate,
              igstAmount,
              totalTax,
              totalAmount,
              paidAmount: 0.0,
              dueAmount,
              isRcm,
            } as any,
          });

          // Create an InvoiceItem for each trip
          for (const trip of trips) {
            const tripSubtotal =
              Number(trip.baseFareCharged) +
              Number(trip.extraKmCharged) +
              Number(trip.toll) +
              Number(trip.parking) +
              Number(trip.stateTaxCharged || 0) +
              Number(trip.mcdCharged || 0) +
              Number(trip.nightChargesCharged || 0) +
              Number(trip.extraHoursCharged || 0) +
              Number(trip.driverAllowance || 0) +
              Number(trip.miscChargesCharged || trip.extraCharges || 0);

            const description = `Duty Slip: ${trip.dutySlip.dutySlipNumber}, Route: ${trip.booking.pickupLocation} to ${trip.booking.dropLocation}`;
            await tx.invoiceItem.create({
              data: {
                tenantId: trips[0].tenantId,
                invoiceId: invoice.id,
                tripId: trip.id,
                description,
                amount: tripSubtotal,
              } as any,
            });
          }

          return invoice;
        });
      } catch (err: any) {
        if (err.code === 'P2002' && attempts < 5) {
          currentInvVal++;
          invoiceNumber = prefix
            ? `${prefix}${currentInvVal}`
            : String(currentInvVal);
          continue;
        }
        throw err;
      }
    }
  }

  async findUninvoicedTrips() {
    // Auto-heal: Find any CLOSED duty slips that do not have a Trip record
    const closedSlipsWithoutTrips = await this.prisma.dutySlip.findMany({
      where: {
        status: 'CLOSED',
        trip: null,
      },
    });

    if (closedSlipsWithoutTrips.length > 0) {
      for (const slip of closedSlipsWithoutTrips) {
        try {
          const startDateTime = slip.startDateTime
            ? new Date(slip.startDateTime).toISOString()
            : undefined;
          const endDateTime = slip.endDateTime
            ? new Date(slip.endDateTime).toISOString()
            : undefined;
          const endKm = Number(slip.endKm) || Number(slip.startKm) || 0;

          await this.tripsService.closeTrip({
            dutySlipId: slip.id,
            endKm,
            startDateTime,
            endDateTime,
            toll: Number(slip.toll) || undefined,
            parking: Number(slip.parking) || undefined,
            driverAllowance: Number(slip.driverAllowance) || undefined,
            nightCharges: Number(slip.nightCharges) || undefined,
            extraCharges: Number(slip.extraCharges) || undefined,
            stateTax: Number(slip.stateTax) || undefined,
            mcd: Number(slip.mcd) || undefined,
          });
        } catch (err) {
          console.error(
            `Failed to auto-heal trip for closed duty slip ${slip.dutySlipNumber}:`,
            err,
          );
        }
      }
    }

    const trips = await this.prisma.trip.findMany({
      where: {
        invoiceItems: {
          none: {},
        },
      },
      include: {
        booking: {
          include: {
            customer: true,
          },
        },
        dutySlip: true,
      },
      orderBy: {
        closedAt: 'desc',
      },
    });

    // Exclude duty slips that were explicitly marked "Billed & Cancelled"
    return trips.filter((trip) => {
      const snap = trip.dutySlip?.pricingSnapshot as Record<
        string,
        unknown
      > | null;
      return snap?.billingState !== 'BILLED_CLOSED';
    });
  }

  private async healInvoiceIfDrifted(invoice: any): Promise<{ repaired: boolean; reasons: string[] }> {
    if (!invoice || !Array.isArray(invoice.items) || invoice.items.length === 0) {
      return { repaired: false, reasons: [] };
    }

    const reasons: string[] = [];
    let syncedAnyTrip = false;

    const driftedSlips = invoice.items
      .map((item: any) => item.trip)
      .filter((trip: any) => {
        const ds = trip?.dutySlip;
        if (!ds?.updatedAt || !trip?.updatedAt) return false;
        const slipNewer =
          new Date(ds.updatedAt).getTime() - new Date(trip.updatedAt).getTime() >
          1000;
        if (!slipNewer) return false;
        // Pre-check actual numeric charge/km drift before opening a DB transaction
        const diff = (a: unknown, b: unknown) =>
          Math.abs(Number(a || 0) - Number(b || 0)) > 0.009;
        const isOutstation = trip.booking?.tripType === TripType.OUTSTATION;
        const snap =
          ds.pricingSnapshot &&
          typeof ds.pricingSnapshot === 'object' &&
          !Array.isArray(ds.pricingSnapshot)
            ? (ds.pricingSnapshot as Record<string, unknown>)
            : null;
        const flexDiff =
          snap?.isFlexible === true && Array.isArray(snap.items)
            ? diff(
                snap.items.reduce(
                  (s: number, it: any) => s + (Number(it?.amount) || 0),
                  0,
                ),
                trip.baseFareCharged,
              )
            : false;
        return (
          flexDiff ||
          diff(ds.toll, trip.toll) ||
          diff(ds.parking, trip.parking) ||
          diff(ds.stateTax, trip.stateTaxCharged) ||
          diff(ds.mcd, trip.mcdCharged) ||
          diff(ds.driverAllowance, trip.driverAllowance) ||
          diff(isOutstation ? 0 : ds.nightCharges, trip.nightChargesCharged) ||
          diff(ds.extraCharges, trip.miscChargesCharged) ||
          diff(ds.startKm, trip.startKm) ||
          (ds.endKm !== null && ds.endKm !== undefined && diff(ds.endKm, trip.endKm))
        );
      });

    const computedPreview = computeInvoiceTotals(invoice);
    if (driftedSlips.length === 0 && !computedPreview.hasDrift) {
      return { repaired: false, reasons: [] };
    }

    await this.prisma.$transaction(async (tx) => {
      for (const trip of driftedSlips) {
        const res = await syncTripFromDutySlipInTx(tx, trip.dutySlip.id, {
          force: false,
          logger: this.logger,
          reasonPrefix: `Auto-healing DutySlip ${trip.dutySlip.dutySlipNumber} (updated after Trip) while loading Invoice ${invoice.invoiceNumber}`,
        });
        if (res.synced) {
          syncedAnyTrip = true;
          reasons.push(...res.reasons);
        }
      }

      if (syncedAnyTrip || computedPreview.hasDrift) {
        if (computedPreview.reasons.length > 0) {
          reasons.push(...computedPreview.reasons);
        }
        await recalculateInvoiceInTx(tx, invoice.id, this.logger);
      }
    });

    if (reasons.length > 0) {
      this.logger.warn(
        `[InvoiceSync] Repaired Invoice ${invoice.invoiceNumber} (${invoice.id}) on read. Root causes: ${reasons.join(' | ')}`,
      );
    }

    return { repaired: syncedAnyTrip || computedPreview.hasDrift, reasons };
  }

  recalculateInvoiceFields(invoice: any) {
    if (!invoice || !invoice.items || invoice.items.length === 0) {
      return invoice;
    }

    const computed = computeInvoiceTotals(invoice);
    const syncedItems = invoice.items.map((item: any) =>
      item.trip
        ? { ...item, amount: computeTripSubtotal(item.trip) }
        : item,
    );

    if (computed.hasDrift && computed.reasons.length > 0) {
      this.logger.warn(
        `[InvoiceSync] Detected drift while formatting Invoice ${invoice.invoiceNumber} (${invoice.id}): ${computed.reasons.join(' | ')}`,
      );
    }

    return {
      ...invoice,
      items: syncedItems,
      ...computed.fields,
    };
  }

  async findAll(query: {
    page?: number;
    limit?: number;
    search?: string;
    status?: InvoiceStatus;
    customerId?: string;
    excludeCancelled?: boolean;
  }) {
    const page = Number(query.page) || 1;
    const limit = Math.min(Number(query.limit) || 10, 100);
    const skip = (page - 1) * limit;

    const where: any = {};
    if (query.customerId) {
      where.customerId = query.customerId;
    }
    if (query.status && (query.status as string) !== 'ALL') {
      where.status = query.status;
    } else if (query.excludeCancelled) {
      where.status = { notIn: [InvoiceStatus.CANCELLED, InvoiceStatus.VOID] };
    } else {
      where.status = { not: InvoiceStatus.CANCELLED };
    }

    if (query.search) {
      where.OR = [
        { invoiceNumber: { contains: query.search, mode: 'insensitive' } },
        {
          customer: {
            name: { contains: query.search, mode: 'insensitive' },
          },
        },
      ];
    }

    const [total, data] = await Promise.all([
      this.prisma.invoice.count({ where }),
      this.prisma.invoice.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          customer: true,
          items: {
            include: {
              trip: {
                include: {
                  booking: {
                    include: {
                      customer: true,
                    },
                  },
                  dutySlip: {
                    include: {
                      driver: true,
                      vehicle: true,
                    },
                  },
                },
              },
            },
          },
        },
      }),
    ]);

    const mappedData = await Promise.all(
      data.map(async (inv) => {
        const healResult = await this.healInvoiceIfDrifted(inv);
        if (healResult.repaired) {
          const fresh = await this.prisma.invoice.findUnique({
            where: { id: inv.id },
            include: {
              customer: true,
              items: {
                include: {
                  trip: {
                    include: {
                      booking: { include: { customer: true } },
                      dutySlip: { include: { driver: true, vehicle: true } },
                    },
                  },
                },
              },
            },
          });
          if (fresh) return this.recalculateInvoiceFields(fresh);
        }
        return this.recalculateInvoiceFields(inv);
      }),
    );

    return {
      data: mappedData,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: string) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { id },
      include: {
        customer: true,
        items: {
          include: {
            trip: {
              include: {
                booking: {
                  include: {
                    customer: true,
                  },
                },
                dutySlip: {
                  include: {
                    driver: true,
                    vehicle: true,
                  },
                },
              },
            },
          },
        },
        payments: {
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found');
    }

    const healResult = await this.healInvoiceIfDrifted(invoice);
    if (healResult.repaired) {
      const fresh = await this.prisma.invoice.findUnique({
        where: { id },
        include: {
          customer: true,
          items: {
            include: {
              trip: {
                include: {
                  booking: { include: { customer: true } },
                  dutySlip: { include: { driver: true, vehicle: true } },
                },
              },
            },
          },
          payments: { orderBy: { createdAt: 'desc' } },
        },
      });
      if (fresh) {
        return {
          ...this.recalculateInvoiceFields(fresh),
          syncInfo: {
            repaired: true,
            reasons: healResult.reasons,
          },
        };
      }
    }

    return this.recalculateInvoiceFields(invoice);
  }

  async update(id: string, dto: UpdateInvoiceDto) {
    return this.prisma.$transaction(async (tx) => {
      const invoice = await tx.invoice.findUnique({
        where: { id },
        include: {
          items: {
            include: {
              trip: {
                include: {
                  booking: true,
                  dutySlip: true,
                },
              },
            },
          },
        },
      });
      if (!invoice) {
        throw new NotFoundException('Invoice not found');
      }

      // First heal any duty slips edited more recently than their trips
      for (const item of invoice.items || []) {
        if (item.trip?.dutySlip?.id) {
          await syncTripFromDutySlipInTx(tx, item.trip.dutySlip.id, {
            force: false,
            logger: this.logger,
            reasonPrefix: `Syncing DutySlip ${item.trip.dutySlip.dutySlipNumber} before updating Invoice ${invoice.invoiceNumber}`,
          });
        }
      }

      // Re-read fresh items after optional trip sync so totals never use stale invoice columns
      const freshInvoice = await tx.invoice.findUnique({
        where: { id },
        include: {
          items: {
            include: {
              trip: {
                include: {
                  booking: true,
                  dutySlip: true,
                },
              },
            },
          },
        },
      });
      if (!freshInvoice) throw new NotFoundException('Invoice not found');

      const data: any = {};
      if (dto.status !== undefined) data.status = dto.status;
      if (dto.invoiceDate !== undefined)
        data.invoiceDate = new Date(dto.invoiceDate);
      if (dto.dueDate !== undefined) data.dueDate = new Date(dto.dueDate);
      if (dto.isRcm !== undefined) data.isRcm = dto.isRcm;
      if (dto.cgstRate !== undefined) data.cgstRate = dto.cgstRate;
      if (dto.sgstRate !== undefined) data.sgstRate = dto.sgstRate;
      if (dto.igstRate !== undefined) data.igstRate = dto.igstRate;
      if (dto.discount !== undefined) data.discount = Math.max(0, Number(dto.discount));

      const currentPaid = Number(freshInvoice.paidAmount);
      const newPaid =
        dto.paidAmount !== undefined ? dto.paidAmount : currentPaid;
      const diff = newPaid - currentPaid;
      if (dto.paidAmount !== undefined) {
        data.paidAmount = newPaid;
      }

      const previewInput = {
        ...freshInvoice,
        isRcm: dto.isRcm !== undefined ? dto.isRcm : freshInvoice.isRcm,
        cgstRate: dto.cgstRate !== undefined ? dto.cgstRate : freshInvoice.cgstRate,
        sgstRate: dto.sgstRate !== undefined ? dto.sgstRate : freshInvoice.sgstRate,
        igstRate: dto.igstRate !== undefined ? dto.igstRate : freshInvoice.igstRate,
        discount: dto.discount !== undefined ? Math.max(0, Number(dto.discount)) : freshInvoice.discount,
        paidAmount: newPaid,
      };
      const computed = computeInvoiceTotals(previewInput);

      for (const itemUpd of computed.itemUpdates) {
        await tx.invoiceItem.update({
          where: { id: itemUpd.id },
          data: {
            amount: itemUpd.amount,
            ...(itemUpd.description !== undefined
              ? { description: itemUpd.description }
              : {}),
          },
        });
      }

      Object.assign(data, computed.fields);

      if (dto.status !== undefined) {
        data.status = dto.status;
      } else if (
        freshInvoice.status === InvoiceStatus.CANCELLED ||
        freshInvoice.status === InvoiceStatus.VOID
      ) {
        data.status = freshInvoice.status;
      }

      const updated = await tx.invoice.update({
        where: { id },
        data,
        include: {
          customer: true,
          items: true,
        },
      });

      if (diff > 0) {
        await tx.payment.create({
          data: {
            tenantId: updated.tenantId,
            invoiceId: id,
            amount: diff,
            paymentDate: new Date(),
            paymentMode: 'BANK_TRANSFER',
            status: 'SUCCESS',
          } as any,
        });
      }

      return updated;
    });
  }

  async remove(id: string) {
    await this.findOne(id);
    return this.prisma.$transaction(async (tx) => {
      await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });
      await tx.payment.deleteMany({ where: { invoiceId: id } });
      return tx.invoice.delete({ where: { id } });
    });
  }

  async cancel(id: string, dto: CancelInvoiceDto = {}) {
    const invoice = await this.findOne(id);
    if (invoice.status === InvoiceStatus.PAID) {
      throw new BadRequestException(
        'Fully paid invoices cannot be cancelled directly. Please process a refund or payment adjustment first.',
      );
    }
    if (
      invoice.status === InvoiceStatus.CANCELLED ||
      invoice.status === InvoiceStatus.VOID
    ) {
      throw new BadRequestException('This invoice is already cancelled.');
    }

    const action =
      dto.dutySlipAction || InvoiceDutySlipAction.OPEN_FOR_REBILL;
    const nowIso = new Date().toISOString();

    if (
      action === InvoiceDutySlipAction.MOVE_TO_INVOICE &&
      !dto.targetInvoiceId
    ) {
      throw new BadRequestException(
        'Please select another bill to move the duty slips into.',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      let targetInvoice: any = null;
      if (action === InvoiceDutySlipAction.MOVE_TO_INVOICE) {
        targetInvoice = await tx.invoice.findFirst({
          where: { id: dto.targetInvoiceId, tenantId: invoice.tenantId },
        });
        if (!targetInvoice) {
          throw new NotFoundException('Target bill not found.');
        }
        if (targetInvoice.id === invoice.id) {
          throw new BadRequestException(
            'Target bill must be different from the cancelled bill.',
          );
        }
        if (targetInvoice.customerId !== invoice.customerId) {
          throw new BadRequestException(
            'Target bill must belong to the same customer.',
          );
        }
        if (
          targetInvoice.status === InvoiceStatus.CANCELLED ||
          targetInvoice.status === InvoiceStatus.VOID
        ) {
          throw new BadRequestException(
            'Cannot move duty slips into a cancelled or void bill.',
          );
        }
      }

      const items = invoice.items || [];

      if (action === InvoiceDutySlipAction.MOVE_TO_INVOICE && targetInvoice) {
        for (const item of items) {
          const trip = item.trip;
          const ds = trip?.dutySlip;
          if (trip) {
            await tx.invoiceItem.create({
              data: {
                tenantId: invoice.tenantId,
                invoiceId: targetInvoice.id,
                tripId: trip.id,
                description: item.description,
                amount: item.amount,
              },
            });
          }
          if (ds) {
            await tx.dutySlip.update({
              where: { id: ds.id },
              data: {
                pricingSnapshot: mergePricingSnapshot(ds.pricingSnapshot, {
                  billingState: 'INVOICED',
                  billedWithoutActiveInvoice: false,
                  movedFromInvoiceId: invoice.id,
                  movedFromInvoiceNumber: invoice.invoiceNumber,
                  movedToInvoiceId: targetInvoice.id,
                  movedToInvoiceNumber: targetInvoice.invoiceNumber,
                  movedAt: nowIso,
                  ...(dto.reason ? { cancelReason: dto.reason } : {}),
                }),
              },
            });
          }
        }
        await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });
        await recalculateInvoiceInTx(tx, targetInvoice.id);
      } else {
        const nextBillingState =
          action === InvoiceDutySlipAction.MARK_BILLED_AND_CANCEL
            ? 'BILLED_CLOSED'
            : 'OPEN_FOR_REBILL';

        for (const item of items) {
          const ds = item.trip?.dutySlip;
          if (!ds) continue;
          await tx.dutySlip.update({
            where: { id: ds.id },
            data: {
              pricingSnapshot: mergePricingSnapshot(ds.pricingSnapshot, {
                billingState: nextBillingState,
                billedWithoutActiveInvoice:
                  nextBillingState === 'BILLED_CLOSED',
                cancelledInvoiceId: invoice.id,
                cancelledInvoiceNumber: invoice.invoiceNumber,
                cancelledAt: nowIso,
                ...(dto.reason ? { cancelReason: dto.reason } : {}),
              }),
            },
          });
        }

        await tx.invoiceItem.deleteMany({
          where: { invoiceId: id },
        });
      }

      const cancelledInvoice = await tx.invoice.update({
        where: { id },
        data: {
          status: InvoiceStatus.CANCELLED,
          baseFare: 0,
          extraKmCharges: 0,
          extraHourCharges: 0,
          toll: 0,
          parking: 0,
          stateTax: 0,
          mcd: 0,
          nightCharges: 0,
          miscCharges: 0,
          subtotal: 0,
          cgstAmount: 0,
          sgstAmount: 0,
          igstAmount: 0,
          totalTax: 0,
          totalAmount: 0,
          dueAmount: 0,
        },
      });

      return {
        ...cancelledInvoice,
        dutySlipAction: action,
        movedToInvoiceNumber: targetInvoice?.invoiceNumber || null,
        affectedDutySlips: items.length,
      };
    });
  }

  async removeItemFromInvoice(invoiceId: string, itemId: string) {
    const invoice = await this.findOne(invoiceId);
    if (
      invoice.status === (InvoiceStatus as any).CANCELLED ||
      invoice.status === InvoiceStatus.VOID
    ) {
      throw new BadRequestException(
        'Cannot modify items on a cancelled invoice',
      );
    }

    const item = await this.prisma.invoiceItem.findFirst({
      where: { id: itemId, invoiceId },
    });
    if (!item) {
      throw new NotFoundException('Invoice item not found in this invoice');
    }

    await this.prisma.invoiceItem.delete({
      where: { id: itemId },
    });

    return this.recalculateAndSaveInvoice(invoiceId);
  }

  async addTripsToInvoice(invoiceId: string, tripIds: string[]) {
    const invoice = await this.findOne(invoiceId);
    if (
      invoice.status === (InvoiceStatus as any).CANCELLED ||
      invoice.status === InvoiceStatus.VOID
    ) {
      throw new BadRequestException('Cannot add items to a cancelled invoice');
    }

    if (!tripIds || tripIds.length === 0) {
      throw new BadRequestException('At least one trip ID is required');
    }

    const existingItems = await this.prisma.invoiceItem.findMany({
      where: { tripId: { in: tripIds } },
    });
    if (existingItems.length > 0) {
      const alreadyInvoiced = existingItems.map((i) => i.tripId).join(', ');
      throw new BadRequestException(
        `Trip(s) already invoiced: ${alreadyInvoiced}`,
      );
    }

    const trips = await this.prisma.trip.findMany({
      where: { id: { in: tripIds } },
      include: {
        booking: { include: { customer: true } },
        dutySlip: true,
      },
    });

    if (trips.length !== tripIds.length) {
      throw new NotFoundException('One or more trips not found');
    }

    const billedClosedTrips = trips.filter((t) => {
      const snap = t.dutySlip?.pricingSnapshot as Record<string, unknown> | null;
      return snap?.billingState === 'BILLED_CLOSED';
    });
    if (billedClosedTrips.length > 0) {
      const slips = billedClosedTrips
        .map((t) => t.dutySlip?.dutySlipNumber || t.id)
        .join(', ');
      throw new BadRequestException(
        `Duty slip(s) marked as "Billed & Cancelled" cannot be added to a bill until reopened: ${slips}`,
      );
    }

    for (const t of trips) {
      if (t.booking.customerId !== invoice.customerId) {
        throw new BadRequestException(
          'Selected trip does not belong to this customer',
        );
      }
    }

    for (const trip of trips) {
      const tripSubtotal =
        Number(trip.baseFareCharged) +
        Number(trip.extraKmCharged) +
        Number(trip.toll) +
        Number(trip.parking) +
        Number(trip.stateTaxCharged || 0) +
        Number(trip.mcdCharged || 0) +
        Number(trip.nightChargesCharged || 0) +
        Number(trip.extraHoursCharged || 0) +
        Number(trip.driverAllowance || 0) +
        Number(trip.miscChargesCharged || trip.extraCharges || 0);

      const description = `Duty Slip: ${trip.dutySlip.dutySlipNumber}, Route: ${trip.booking.pickupLocation} to ${trip.booking.dropLocation}`;
      await this.prisma.invoiceItem.create({
        data: {
          tenantId: invoice.tenantId,
          invoiceId: invoice.id,
          tripId: trip.id,
          description,
          amount: tripSubtotal,
        } as any,
      });
    }

    return this.recalculateAndSaveInvoice(invoiceId);
  }

  async recalculateAndSaveInvoice(invoiceId: string) {
    const updated = await this.prisma.$transaction(async (tx) => {
      return recalculateInvoiceInTx(tx, invoiceId, this.logger);
    });
    if (!updated) throw new NotFoundException('Invoice not found');
    return this.findOne(invoiceId);
  }

  async generatePdf(id: string): Promise<Buffer> {
    const invoice = await this.prisma.invoice.findUnique({
      where: { id },
      include: {
        customer: true,
        items: {
          include: {
            trip: {
              include: {
                booking: {
                  include: {
                    customer: {
                      include: {
                        rateCards: {
                          include: {
                            vehicleCategory: true,
                          },
                        },
                      },
                    },
                  },
                },
                dutySlip: {
                  include: {
                    driver: true,
                    vehicle: true,
                  },
                },
              },
            },
          },
        },
        payments: {
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found');
    }

    // Heal drifted trip/invoice totals before generating PDF so printed bill matches UI & DB
    const healResult = await this.healInvoiceIfDrifted(invoice);
    const freshInvoice = healResult.repaired
      ? (await this.prisma.invoice.findUnique({
          where: { id },
          include: {
            customer: true,
            items: {
              include: {
                trip: {
                  include: {
                    booking: {
                      include: {
                        customer: {
                          include: {
                            rateCards: {
                              include: { vehicleCategory: true },
                            },
                          },
                        },
                      },
                    },
                    dutySlip: {
                      include: { driver: true, vehicle: true },
                    },
                  },
                },
              },
            },
            payments: { orderBy: { createdAt: 'desc' } },
          },
        })) || invoice
      : invoice;

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: freshInvoice.tenantId },
    });

    const tenantRateCards = await this.prisma.rateCard.findMany({
      where: { tenantId: invoice.tenantId, status: 'ACTIVE' },
      include: { vehicleCategory: true },
    });

    const companyName = tenant?.name || 'TRAVEL DREAM';
    const companyAddress =
      tenant?.companyAddress ||
      'E57/A,HARI NAGAR EXTN-PART-II\nBADARPUR,NEW DELHI-110044 NEW\nDELHI 110044';
    const companyPhone = tenant?.companyPhone || '9310632440\n9560352484';
    const companyEmail = tenant?.companyEmail || 'traveldream1812@gmail.com';
    const companyGst = tenant?.companyGst || '07CICPS3802E2ZH';
    const companyPan = tenant?.companyPan || 'CICPS3802E';
    const sacNo = tenant?.sacNo || '9966';
    const serviceCategory = tenant?.serviceCategory || 'Rent-A-Cab';

    const bankName = tenant?.bankName || 'HDFC BANK';
    const bankBranch = tenant?.bankBranch || 'BADARPUR BRANCH';
    const bankAccountNo = tenant?.bankAccountNo || '50100234567890';
    const bankIfsc = tenant?.bankIfsc || 'HDFC0001234';
    const bankAccountHolder = tenant?.bankAccountHolder || 'TRAVEL DREAM';

    // Theme values
    const primaryColor = tenant?.pdfColorPrimary || '#1E3A8A';
    const isRefined = tenant?.pdfTheme === 'REFINED';
    const showTerms = tenant?.pdfShowTerms !== false;
    const showBank = tenant?.pdfShowBank !== false;

    // Font mapping
    let fontRegular = 'Helvetica';
    let fontBold = 'Helvetica-Bold';
    if (tenant?.pdfFontFamily === 'Times-Roman') {
      fontRegular = 'Times-Roman';
      fontBold = 'Times-Bold';
    } else if (tenant?.pdfFontFamily === 'Courier') {
      fontRegular = 'Courier';
      fontBold = 'Courier-Bold';
    }

    const [logoBuffer, badgeBuffer, signatureBuffer, fallbackLogoBuffer] =
      await Promise.all([
        (async () => {
          const logoUrl = tenant?.logoUrl || '/logo.png';
          if (logoUrl.startsWith('http://') || logoUrl.startsWith('https://')) {
            try {
              const res = await fetch(logoUrl, {
                signal: AbortSignal.timeout(3000),
              });
              if (res.ok) {
                return Buffer.from(await res.arrayBuffer());
              }
            } catch (e: any) {
              console.warn(
                'Failed to fetch logo from URL:',
                logoUrl,
                e.message,
              );
            }
          } else {
            try {
              const fs = require('fs');
              const cleanPath = logoUrl.replace(/^\//, '');
              const pathsToTry = [
                path.resolve(__dirname, '..', 'assets', cleanPath),
                path.resolve(
                  __dirname,
                  '..',
                  '..',
                  'frontend',
                  'public',
                  cleanPath,
                ),
                path.resolve(
                  __dirname,
                  '..',
                  '..',
                  '..',
                  'frontend',
                  'public',
                  cleanPath,
                ),
                path.resolve(logoUrl),
              ];
              for (const p of pathsToTry) {
                if (fs.existsSync(p)) {
                  return fs.readFileSync(p);
                }
              }
            } catch (e: any) {
              console.warn(
                'Failed to read logo from local path:',
                logoUrl,
                e.message,
              );
            }
          }
          return null;
        })(),
        (async () => {
          const badgeUrl =
            'https://res.cloudinary.com/dletrtogt/image/upload/v1718363717/satisfaction_guaranteed.png';
          try {
            const res = await fetch(badgeUrl, {
              signal: AbortSignal.timeout(3000),
            });
            if (res.ok) {
              return Buffer.from(await res.arrayBuffer());
            }
          } catch (e: any) {
            console.warn('Failed to fetch satisfaction badge:', e.message);
          }
          return null;
        })(),
        (async () => {
          const sigUrl = tenant?.digitalSignatureUrl;
          if (!sigUrl) return null;

          if (sigUrl.startsWith('data:image/')) {
            try {
              const base64Data = sigUrl.split(',')[1];
              if (base64Data) return Buffer.from(base64Data, 'base64');
            } catch (e: any) {
              console.warn(
                'Failed to parse base64 digital signature:',
                e.message,
              );
            }
          }

          if (sigUrl.startsWith('http://') || sigUrl.startsWith('https://')) {
            try {
              const res = await fetch(sigUrl, {
                signal: AbortSignal.timeout(3000),
              });
              if (res.ok) {
                return Buffer.from(await res.arrayBuffer());
              }
            } catch (e: any) {
              console.warn(
                'Failed to fetch digital signature from URL:',
                sigUrl,
                e.message,
              );
            }
          }

          try {
            const fs = require('fs');
            const cleanPath = sigUrl.replace(/^\//, '');
            const pathsToTry = [
              path.resolve(__dirname, '..', 'assets', cleanPath),
              path.resolve(
                __dirname,
                '..',
                '..',
                'frontend',
                'public',
                cleanPath,
              ),
              path.resolve(
                __dirname,
                '..',
                '..',
                '..',
                'frontend',
                'public',
                cleanPath,
              ),
              path.resolve(cleanPath),
              path.resolve(sigUrl),
            ];
            for (const p of pathsToTry) {
              if (fs.existsSync(p)) {
                return fs.readFileSync(p);
              }
            }
          } catch (e: any) {
            console.warn(
              'Failed to read digital signature from local path:',
              sigUrl,
              e.message,
            );
          }

          return null;
        })(),
        (async () => {
          try {
            const fs = require('fs');
            const fallbackPaths = [
              path.resolve(__dirname, '..', 'assets', 'logo.png'),
              path.resolve(
                __dirname,
                '..',
                '..',
                'frontend',
                'public',
                'logo.png',
              ),
              path.resolve(
                __dirname,
                '..',
                '..',
                '..',
                'frontend',
                'public',
                'logo.png',
              ),
            ];
            for (const p of fallbackPaths) {
              if (fs.existsSync(p)) {
                return await fs.promises.readFile(p);
              }
            }
          } catch (e) {
            console.warn('Failed to pre-load fallback logo:', e);
          }
          return null;
        })(),
      ]);

    const parsedInvoice = this.recalculateInvoiceFields(freshInvoice);

    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ margin: 50, size: 'A4' });
      const chunks: Buffer[] = [];

      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', (err) => reject(err));

      let pageNum = 1;

      const normalizeText = (val: unknown): string =>
        String(val ?? '')
          .replace(/\r\n/g, '\n')
          .replace(/\r/g, '\n');

      const fitFontSize = (
        text: string,
        fontName: string,
        maxWidth: number,
        baseSize: number,
        minSize = 6,
      ): number => {
        if (!text) return baseSize;
        doc.font(fontName);
        let size = baseSize;
        while (size > minSize) {
          doc.fontSize(size);
          if (doc.widthOfString(text) <= maxWidth) break;
          size -= 0.5;
        }
        return size;
      };

      const drawHeader = (pNum: number): number => {
        // Temporarily change bottom margin to prevent PDFKit from triggering a page break on the footer page number
        const oldBottomMargin = doc.page.margins.bottom;
        doc.page.margins.bottom = 10;

        // Draw page number at the bottom of the page
        doc
          .fillColor('#64748B')
          .fontSize(7.5)
          .font(fontRegular)
          .text(`Page ${pNum}`, 50, 810, {
            align: 'right',
            width: 495,
            lineBreak: false,
          });

        // Restore bottom margin
        doc.page.margins.bottom = oldBottomMargin;

        // Header layout
        const titleStr = normalizeText(
          tenant?.invoiceTitle || 'TAX INVOICE',
        ).toUpperCase();
        const companyNameUpper = normalizeText(companyName).toUpperCase();

        // Left logo (tenant logo)
        let hasDrawnLogo = false;
        if (logoBuffer && !tenant?.hideLogoOnPdf) {
          try {
            doc.image(logoBuffer, 50, 18, {
              width: 90,
              height: 42,
              fit: [90, 42],
            });
            hasDrawnLogo = true;
          } catch (e) {
            console.warn('Failed to draw tenant logo:', e);
          }
        }

        if (!hasDrawnLogo && fallbackLogoBuffer && !tenant?.hideLogoOnPdf) {
          try {
            doc.image(fallbackLogoBuffer, 50, 18, {
              width: 90,
              height: 42,
              fit: [90, 42],
            });
          } catch (fallbackErr) {
            console.warn('Failed to draw fallback logo:', fallbackErr);
          }
        }

        // Center Tax Invoice + Brand Name (sized & wrapped dynamically to never hit divider)
        const titleFontSize = fitFontSize(titleStr, fontBold, 295, 10, 7.5);
        doc.fillColor('#000000').fontSize(titleFontSize).font(fontBold);
        const titleHeight = doc.heightOfString(titleStr, { width: 295 });
        doc.text(titleStr, 150, 18, {
          align: 'center',
          width: 295,
          underline: true,
        });

        const companyNameY = 18 + Math.max(12, titleHeight + 2);
        const companyNameColor = tenant?.pdfColorCompanyName || '#E11D48';
        const nameFontSize = fitFontSize(
          companyNameUpper,
          fontBold,
          295,
          22,
          11,
        );
        doc.fillColor(companyNameColor).fontSize(nameFontSize).font(fontBold);
        const nameHeight = doc.heightOfString(companyNameUpper, { width: 295 });
        doc.text(companyNameUpper, 150, companyNameY, {
          align: 'center',
          width: 295,
        });

        // Right logo (satisfaction guaranteed badge)
        if (badgeBuffer) {
          try {
            doc.image(badgeBuffer, 455, 18, {
              width: 90,
              height: 42,
              fit: [90, 42],
            });
          } catch (e) {
            console.warn('Failed to draw satisfaction badge:', e);
          }
        }

        // Horizontal line separating header
        const headerDividerY = Math.max(65, companyNameY + nameHeight + 6);
        doc
          .moveTo(50, headerDividerY)
          .lineTo(545, headerDividerY)
          .lineWidth(0.5)
          .stroke('#CBD5E1');

        // Top Company Info Table / Box (dynamic height so nothing overflows)
        const gridY = headerDividerY + 5;
        const safeGst = normalizeText(companyGst);
        const safeSac = normalizeText(sacNo);
        const safePan = normalizeText(companyPan);
        const safeStateCode = safeGst.substring(0, 2) || '07';
        const safeServiceCategory = normalizeText(serviceCategory);
        const safeCompanyAddr = normalizeText(companyAddress);
        const safeCompanyEmail = normalizeText(companyEmail);
        const contactLines = normalizeText(companyPhone)
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);

        // Measure Column 1
        doc.fontSize(7.5);
        const col1Items = [
          { label: 'GSTIN.:', value: safeGst, valX: 105 },
          { label: 'SAC NO.:', value: safeSac, valX: 105 },
          { label: 'PAN NO.:', value: safePan, valX: 105 },
          { label: 'STATE CODE:', value: safeStateCode, valX: 112 },
          { label: 'S.T.Ctgry:', value: safeServiceCategory, valX: 105 },
        ];
        const col1Heights = col1Items.map((item) => {
          const valW = 175 - item.valX - 4;
          const valFont = fitFontSize(item.value, fontRegular, valW, 7.5, 6);
          doc.font(fontRegular).fontSize(valFont);
          return Math.max(10, doc.heightOfString(item.value, { width: valW }) + 1);
        });
        const col1TotalH =
          5 + col1Heights.reduce((sum, h) => sum + h, 0) + 4;

        // Measure Column 2
        doc.font(fontRegular).fontSize(7.5);
        const addrHeight = safeCompanyAddr
          ? doc.heightOfString(safeCompanyAddr, { width: 195 })
          : 0;
        const emailValW = 380 - 220 - 5;
        const emailFont = fitFontSize(
          safeCompanyEmail,
          fontRegular,
          emailValW,
          7.5,
          6,
        );
        doc.font(fontRegular).fontSize(emailFont);
        const emailHeight = safeCompanyEmail
          ? doc.heightOfString(safeCompanyEmail, { width: emailValW })
          : 9;
        const col2EmailRelY = Math.max(40, 5 + addrHeight + 5);
        const col2TotalH = col2EmailRelY + Math.max(10, emailHeight) + 5;

        // Measure Column 3
        doc.font(fontRegular).fontSize(7.5);
        const contactValW = 545 - 435 - 5;
        const contactLineHeights = contactLines.map((line) => {
          const cFont = fitFontSize(line, fontRegular, contactValW, 7.5, 6);
          doc.font(fontRegular).fontSize(cFont);
          return {
            text: line,
            fontSize: cFont,
            height: Math.max(10, doc.heightOfString(line, { width: contactValW }) + 1),
          };
        });
        const col3TotalH =
          15 + contactLineHeights.reduce((sum, item) => sum + item.height, 0) + 4;

        const gridH = Math.max(55, col1TotalH, col2TotalH, col3TotalH);

        doc.rect(50, gridY, 495, gridH).stroke('#CBD5E1');
        doc
          .moveTo(175, gridY)
          .lineTo(175, gridY + gridH)
          .stroke('#CBD5E1');
        doc
          .moveTo(380, gridY)
          .lineTo(380, gridY + gridH)
          .stroke('#CBD5E1');

        // Draw Column 1: GST Details
        let col1Y = gridY + 5;
        col1Items.forEach((item, i) => {
          const valW = 175 - item.valX - 4;
          const valFont = fitFontSize(item.value, fontRegular, valW, 7.5, 6);
          doc.fillColor(primaryColor).fontSize(7.5).font(fontBold);
          doc.text(item.label, 55, col1Y, { width: item.valX - 55, lineBreak: false });
          doc.fillColor('#0E1218').font(fontRegular).fontSize(valFont);
          doc.text(item.value, item.valX, col1Y, { width: valW });
          col1Y += col1Heights[i];
        });

        // Draw Column 2: Full Address
        doc.fillColor('#0E1218').font(fontRegular).fontSize(7.5);
        doc.text(safeCompanyAddr, 180, gridY + 5, { width: 195 });
        doc
          .fillColor(primaryColor)
          .font(fontBold)
          .fontSize(7.5)
          .text('Email ID:', 180, gridY + col2EmailRelY, {
            width: 38,
            lineBreak: false,
          });
        doc
          .fillColor('#0E1218')
          .font(fontRegular)
          .fontSize(emailFont)
          .text(safeCompanyEmail, 220, gridY + col2EmailRelY, {
            width: emailValW,
          });

        // Draw Column 3: Contact
        doc
          .fillColor(primaryColor)
          .font(fontBold)
          .fontSize(7.5)
          .text('Contact No.:', 385, gridY + 5, {
            width: 48,
            lineBreak: false,
          });
        let contactY = gridY + 15;
        for (const item of contactLineHeights) {
          doc.fillColor('#0E1218').font(fontRegular).fontSize(item.fontSize);
          doc.text(item.text, 435, contactY, { width: contactValW });
          contactY += item.height;
        }

        // Bill to and Invoice details box (dynamic height so long names/addresses never collide)
        const billY = gridY + gridH + 5;
        const clientName = normalizeText(parsedInvoice.customer?.name);
        const clientAddr = normalizeText(
          parsedInvoice.customer?.billingAddress,
        );
        const clientGst = normalizeText(
          parsedInvoice.customer?.gstNumber || 'N/A',
        );
        const clientPan = parsedInvoice.customer?.gstNumber
          ? normalizeText(parsedInvoice.customer.gstNumber.substring(2, 12))
          : 'N/A';
        const clientStateCode = parsedInvoice.customer?.gstNumber
          ? normalizeText(parsedInvoice.customer.gstNumber.substring(0, 2))
          : 'N/A';
        const billNo = normalizeText(parsedInvoice.invoiceNumber);
        const billDate = new Date(parsedInvoice.invoiceDate).toLocaleDateString(
          'en-GB',
        );

        const clientValW = 350 - 115 - 5;
        doc.font(fontBold).fontSize(8);
        const clientNameH = clientName
          ? doc.heightOfString(clientName, { width: clientValW })
          : 10;
        const clientAddrRelY = 5 + Math.max(10, clientNameH + 2);

        doc.font(fontRegular).fontSize(8);
        const clientAddrH = clientAddr
          ? doc.heightOfString(clientAddr, { width: clientValW })
          : 10;
        const clientGstRelY = Math.max(40, clientAddrRelY + Math.max(10, clientAddrH + 3));
        const clientPanRelY = clientGstRelY + 10;
        const clientStateRelY = clientPanRelY + 10;
        const leftBillH = clientStateRelY + 12;

        const invValW = 545 - 405 - 5;
        const billNoFont = fitFontSize(billNo, fontRegular, invValW, 8, 6);
        doc.font(fontRegular).fontSize(billNoFont);
        const billNoH = billNo
          ? doc.heightOfString(billNo, { width: invValW })
          : 10;
        const billDateRelY = Math.max(18, 5 + Math.max(10, billNoH + 3));
        const rightBillH = billDateRelY + 15;

        const billH = Math.max(65, leftBillH, rightBillH);

        doc.rect(50, billY, 495, billH).stroke('#CBD5E1');
        doc
          .moveTo(350, billY)
          .lineTo(350, billY + billH)
          .stroke('#CBD5E1');

        // Left Column: Client Details (Full Address)
        doc.fillColor(primaryColor).font(fontBold).fontSize(8);
        doc.text('Client Name :', 55, billY + 5, { width: 58, lineBreak: false });
        doc.text('Address :', 55, billY + clientAddrRelY, {
          width: 58,
          lineBreak: false,
        });
        doc.text('G.S.T. IN :', 55, billY + clientGstRelY, {
          width: 58,
          lineBreak: false,
        });
        doc.text('PAN No :', 55, billY + clientPanRelY, {
          width: 58,
          lineBreak: false,
        });
        doc.text('State Code :', 55, billY + clientStateRelY, {
          width: 58,
          lineBreak: false,
        });

        doc.fillColor(primaryColor).font(fontBold).fontSize(8);
        doc.text(clientName, 115, billY + 5, { width: clientValW });
        doc.fillColor('#0E1218').font(fontRegular).fontSize(8);
        doc.text(clientAddr, 115, billY + clientAddrRelY, {
          width: clientValW,
        });
        doc.text(clientGst, 115, billY + clientGstRelY, { width: clientValW });
        doc.text(clientPan, 115, billY + clientPanRelY, { width: clientValW });
        doc.text(clientStateCode, 115, billY + clientStateRelY, {
          width: clientValW,
        });

        // Right Column: Invoice Details
        doc.fillColor(primaryColor).font(fontBold).fontSize(8);
        doc.text('Bill No. :', 355, billY + 5, { width: 48, lineBreak: false });
        doc.text('Bill Date :', 355, billY + billDateRelY, {
          width: 48,
          lineBreak: false,
        });

        doc.fillColor('#0E1218').font(fontRegular).fontSize(billNoFont);
        doc.text(billNo, 405, billY + 5, { width: invValW });
        doc.fontSize(8).text(billDate, 405, billY + billDateRelY, {
          width: invValW,
        });

        // Table Header (Customizable background and text color)
        const tableHeaderY = billY + billH + 5;
        const tableHeaderBg = tenant?.pdfColorTableHeaderBg || primaryColor;
        const tableHeaderText = tenant?.pdfColorTableHeaderText || '#FFFFFF';
        doc.rect(50, tableHeaderY, 495, 20).fill(tableHeaderBg);

        doc.fillColor(tableHeaderText).fontSize(8.5).font(fontBold);
        doc.text('Date/D.S. No.', 52, tableHeaderY + 6, {
          width: 61,
          align: 'center',
          lineBreak: false,
        });
        doc.text('Vehicle Detail', 117, tableHeaderY + 6, {
          width: 56,
          align: 'center',
          lineBreak: false,
        });
        doc.text('Duty Description / Particulars', 178, tableHeaderY + 6, {
          width: 254,
          lineBreak: false,
        });
        doc.text('Rate', 437, tableHeaderY + 6, {
          width: 51,
          align: 'center',
          lineBreak: false,
        });
        doc.text('Amount', 492, tableHeaderY + 6, {
          width: 51,
          align: 'center',
          lineBreak: false,
        });
        doc.fillColor('#000000');

        return tableHeaderY + 20;
      };

      let tableBodyStartY = drawHeader(pageNum);
      let currentY = tableBodyStartY;
      const bottomLimit = 730;
      const footerSafeBottomY = 795;

      // Draw table contents
      if (parsedInvoice.items && parsedInvoice.items.length > 0) {
        for (let idx = 0; idx < parsedInvoice.items.length; idx++) {
          const item = parsedInvoice.items[idx];
          const trip = item.trip;
          if (!trip) continue;

          const ds = trip.dutySlip;
          const booking = trip.booking;

          const startDateRaw =
            ds?.reportingTime || ds?.startDateTime || trip?.startDateTime || booking?.pickupDate;
          const endDateRaw = ds?.endDateTime || trip?.endDateTime;

          const formatDateStr = (dt: any) => {
            if (!dt) return '';
            const d = new Date(dt);
            if (isNaN(d.getTime())) return '';
            return d.toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata' });
          };

          const startDateStr = formatDateStr(startDateRaw);
          const endDateStr = formatDateStr(endDateRaw);
          const rawDsNo = ds.dutySlipNumber || '';
          const dsNo = rawDsNo.replace(/^(DS|BK|INV)-/i, '').replace(/^20\d\d-/, '');

          const dateLines: string[] = [];
          if (startDateStr && endDateStr && startDateStr !== endDateStr) {
            dateLines.push(startDateStr);
            dateLines.push('To');
            dateLines.push(endDateStr);
            dateLines.push(dsNo);
          } else {
            if (startDateStr) dateLines.push(startDateStr);
            dateLines.push(dsNo);
          }

          const vehicleModel =
            ds.vehicle.model.split(' ')[0] || ds.vehicle.vehicleType;
          const vehicleNo = ds.vehicle.vehicleNumber.slice(-4);

          // Build Particulars Sub-rows
          const particularsRows: {
            label: string;
            rate?: string;
            amount?: string;
          }[] = [];

          const empId = booking.employeeId || ds.employeeId;
          if (empId) {
            particularsRows.push({ label: `Emp Id - ${empId}` });
          }

          const rawGuest = (
            ds.guestName ||
            booking.guestName ||
            ''
          ).trim();
          if (rawGuest) {
            const salutation = ds.guestSalutation || booking.guestSalutation;
            const guestVal =
              (salutation ? salutation.trim() + ' ' : '') + rawGuest;
            particularsRows.push({ label: `Guest - ${guestVal}` });
          }

          const defaultRoute = `${booking.pickupLocation.toUpperCase()} TO ${booking.dropLocation.toUpperCase()}`;
          let customParticulars: Array<{
            particular: string;
            rate: number;
            quantity: number;
            amount: number;
          }> = [];
          let isFlexibleDuty = false;
          let userRemarksText = (ds.remarks || booking.remarks || '').trim();

          let flexibleMiscCharges = 0;
          let parsedPackageKm: number | null = null;
          let parsedPackageHours: number | null = null;
          let parsedRateCardId: string | null = null;
          let persistedBilledKm: number | null = null;
          let persistedBilledHours: number | null = null;
          let persistedExtraKmRate: number | null = null;
          let persistedExtraHourRate: number | null = null;
          let persistedNightUnits: number | null = null;

          let pricingData: Record<string, unknown> | null = null;
          const savedPricingSnapshot = ds.pricingSnapshot;
          if (
            savedPricingSnapshot &&
            typeof savedPricingSnapshot === 'object' &&
            !Array.isArray(savedPricingSnapshot)
          ) {
            pricingData = savedPricingSnapshot as Record<string, unknown>;
          } else if (userRemarksText.startsWith('{')) {
            try {
              const legacyPricingData: unknown = JSON.parse(userRemarksText);
              if (
                legacyPricingData &&
                typeof legacyPricingData === 'object' &&
                !Array.isArray(legacyPricingData)
              ) {
                pricingData = legacyPricingData as Record<string, unknown>;
              }
            } catch {
              pricingData = null;
            }
          }

          if (pricingData) {
            const savedItems = pricingData.items;
            if (
              pricingData.isFlexible === true &&
              Array.isArray(savedItems)
            ) {
              isFlexibleDuty = true;
            }
            if (Array.isArray(savedItems)) {
              customParticulars = savedItems as typeof customParticulars;
            }
            if (typeof pricingData.userNotes === 'string') {
              userRemarksText = pricingData.userNotes.trim();
            }
            if (pricingData.miscCharges !== undefined) {
              flexibleMiscCharges = Number(pricingData.miscCharges) || 0;
            }
            if (pricingData.packageKm !== undefined) {
              parsedPackageKm = Number(pricingData.packageKm) || null;
            }
            if (pricingData.packageHours !== undefined) {
              parsedPackageHours = Number(pricingData.packageHours) || null;
            }
            if (typeof pricingData.rateCardId === 'string') {
              parsedRateCardId = pricingData.rateCardId;
            }
            const topNightUnits = Number(pricingData.nightUnits);
            if (Number.isFinite(topNightUnits) && topNightUnits > 0) {
              persistedNightUnits = Math.round(topNightUnits);
            }

            const formData = pricingData.formData;
            if (
              formData &&
              typeof formData === 'object' &&
              !Array.isArray(formData)
            ) {
              const savedFormData = formData as Record<string, unknown>;
              const billedKm = Number(savedFormData.billedKm);
              const billedHours = Number(savedFormData.billedHours);
              const extraKmRate = Number(savedFormData.extraKmRate);
              const extraHourRate = Number(savedFormData.extraHourRate);
              const nightUnits = Number(savedFormData.nightUnits);
              if (Number.isFinite(billedKm)) {
                persistedBilledKm = billedKm;
              }
              if (Number.isFinite(billedHours)) {
                persistedBilledHours = billedHours;
              }
              if (Number.isFinite(extraKmRate) && extraKmRate > 0) {
                persistedExtraKmRate = extraKmRate;
              }
              if (Number.isFinite(extraHourRate) && extraHourRate > 0) {
                persistedExtraHourRate = extraHourRate;
              }
              if (
                persistedNightUnits === null &&
                Number.isFinite(nightUnits) &&
                nightUnits > 0
              ) {
                persistedNightUnits = Math.round(nightUnits);
              }
            }
          }

          // Find customer / tenant rate card matching vehicle category & package base fare charged
          const vCatName = ds?.vehicle?.vehicleType || ds?.vehicle?.model;
          const reqType = booking.vehicleTypeRequired;
          const allCustCards = booking.customer?.rateCards || [];
          const allCandidateCards = [...allCustCards, ...(tenantRateCards || [])];

          // 0. Try exact saved rateCardId
          let rc = parsedRateCardId
            ? allCandidateCards.find((r: any) => r.id === parsedRateCardId)
            : null;

          // 1. Try to match by vehicle category AND base fare charged
          if (!rc) {
            rc = allCandidateCards.find(
              (r: any) =>
                (r.vehicleCategory?.name?.toLowerCase() === vCatName?.toLowerCase() ||
                 r.vehicleCategory?.name?.toLowerCase() === reqType?.toLowerCase()) &&
                (Number(r.fullDayRate) === Number(trip.baseFareCharged) ||
                 Number(r.halfDayRate) === Number(trip.baseFareCharged)) &&
                r.customerId === booking.customerId
            );
          }

          // 2. Try any customer card matching base fare charged
          if (!rc) {
            rc = allCustCards.find(
              (r: any) =>
                Number(r.fullDayRate) === Number(trip.baseFareCharged) ||
                Number(r.halfDayRate) === Number(trip.baseFareCharged)
            );
          }

          // 3. Try tenant cards matching category and base fare charged
          if (!rc) {
            rc = (tenantRateCards || []).find(
              (r: any) =>
                (r.vehicleCategory?.name?.toLowerCase() === vCatName?.toLowerCase() ||
                 r.vehicleCategory?.name?.toLowerCase() === reqType?.toLowerCase()) &&
                (Number(r.fullDayRate) === Number(trip.baseFareCharged) ||
                 Number(r.halfDayRate) === Number(trip.baseFareCharged))
            );
          }

          // 4. Fallback: match by category or take latest customer card
          if (!rc) {
            const custMatches = allCustCards.filter(
              (r: any) =>
                r.vehicleCategory?.name?.toLowerCase() === vCatName?.toLowerCase() ||
                r.vehicleCategory?.name?.toLowerCase() === reqType?.toLowerCase()
            );
            rc = custMatches[custMatches.length - 1];
          }

          if (!rc) {
            const tenantMatches = (tenantRateCards || []).filter(
              (r: any) =>
                r.vehicleCategory?.name?.toLowerCase() === vCatName?.toLowerCase() ||
                r.vehicleCategory?.name?.toLowerCase() === reqType?.toLowerCase()
            );
            rc = tenantMatches[tenantMatches.length - 1] || allCandidateCards[0];
          }

          const totalDays = Math.max(1, Number(trip.totalDays) || 1);

          let dutyTypeName = 'LOCAL DUTY';
          if (booking.tripType === TripType.OUTSTATION) {
            dutyTypeName = 'OUTSTATION DUTY';
          } else if (booking.tripType === TripType.AIRPORT_TRANSFER) {
            dutyTypeName = 'TRANSFER (AIRPORT / RAILWAY)';
          }

          if (isFlexibleDuty) {
            if (booking.tripType === TripType.OUTSTATION && userRemarksText) {
              particularsRows.push({
                label: `Remarks: ${userRemarksText.toUpperCase()}`,
              });
            }
            for (const item of customParticulars) {
              const rateVal = Number(item.rate) || 0;
              const amtVal = Number(item.amount) || 0;
              particularsRows.push({
                label: item.particular.toUpperCase(),
                rate: rateVal > 0 ? rateVal.toFixed(2) : undefined,
                amount: amtVal.toFixed(2),
              });
            }
          } else if (booking.tripType === TripType.OUTSTATION) {
            particularsRows.push({
              label: `OUTSTATION : ${trip.totalKm} KM & ${totalDays} DAY(S)`,
            });
            if (userRemarksText) {
              particularsRows.push({ label: userRemarksText.toUpperCase() });
            } else {
              particularsRows.push({ label: defaultRoute });
            }
            const minKmDay = Number(rc?.minKmPerDay) || 250;
            particularsRows.push({
              label: `( As Per ${minKmDay} Km per Day min. running limit )`,
            });
          } else if (booking.tripType === TripType.HOURLY_RENTAL) {
            // Omit flexible duty package title per user requirement
          } else {
            particularsRows.push({
              label: `${dutyTypeName} : ${trip.totalKm} Kms & ${Number(trip.totalHours || 0).toFixed(2)} Hrs. Duty`,
            });
          }

          if (!isFlexibleDuty) {
            // Resolve accurate package limits based on matched rate card and trip charge
            let baseKm = 120;
            let baseHr = 12;

            if (booking.tripType === TripType.OUTSTATION) {
              baseKm = totalDays * (Number(rc?.minKmPerDay) || 250);
              baseHr = 24 * totalDays;
            } else if (
              booking.tripType === TripType.AIRPORT_TRANSFER ||
              (Number(trip.baseFareCharged) > 0 &&
                Number(rc?.halfDayRate) > 0 &&
                Number(trip.baseFareCharged) === Number(rc?.halfDayRate) &&
                Number(rc?.halfDayRate) !== Number(rc?.fullDayRate))
            ) {
              baseKm = Number(rc?.minKm) || 40;
              baseHr = Number(rc?.minHr) || 4;
            } else if (parsedPackageKm && parsedPackageHours) {
              baseKm = parsedPackageKm;
              baseHr = parsedPackageHours;
            } else {
              const cardKm = Number(rc?.fullKm || rc?.minKm || rc?.includedKm);
              const cardHr = Number(rc?.fullHr || rc?.minHr);
              baseKm = cardKm > 0 ? cardKm : 120;
              baseHr = cardHr > 0 ? cardHr : 12;
            }

            particularsRows.push({
              label:
                booking.tripType === TripType.OUTSTATION
                  ? `UPTO ${baseKm} Kms. & ${totalDays} Days Duty`
                  : `UPTO ${baseKm} Kms. & ${baseHr} Hrs Duty`,
              rate: Number(trip.baseFareCharged).toFixed(2),
              amount: Number(trip.baseFareCharged).toFixed(2),
            });

            // Extra KM Row
            if (Number(trip.extraKmCharged) > 0) {
              const billableKm = persistedBilledKm ?? Number(trip.totalKm);
              const extraKmQty = Math.max(0, billableKm - baseKm);
              const extraKmRate =
                persistedExtraKmRate ||
                (extraKmQty > 0
                  ? Number(trip.extraKmCharged) / extraKmQty
                  : Number(rc?.extraKmRate || 14));
              const displayQty =
                extraKmQty > 0
                  ? extraKmQty
                  : Number(trip.extraKmCharged) / extraKmRate;
              particularsRows.push({
                label: `Extra Km ${displayQty.toFixed(2)} @`,
                rate: extraKmRate.toFixed(2),
                amount: Number(trip.extraKmCharged).toFixed(2),
              });
            }

            // Extra Hours Row
            if (Number(trip.extraHoursCharged) > 0) {
              const billableHours =
                persistedBilledHours ?? Number(trip.totalHours || 0);
              const extraHrsQty = Math.max(0, billableHours - baseHr);
              const extraHrsRate =
                persistedExtraHourRate ||
                (extraHrsQty > 0
                  ? Number(trip.extraHoursCharged) / extraHrsQty
                  : Number(rc?.extraHourRate || 150));
              const displayHrsQty =
                extraHrsQty > 0
                  ? extraHrsQty
                  : Number(trip.extraHoursCharged) / extraHrsRate;
              particularsRows.push({
                label: `Extra Hrs ${displayHrsQty.toFixed(2)} @`,
                rate: extraHrsRate.toFixed(2),
                amount: Number(trip.extraHoursCharged).toFixed(2),
              });
            }

            // Driver Allowance Row
            if (Number(trip.driverAllowance) > 0) {
              const daTotal = Number(trip.driverAllowance);
              const daRate = daTotal / totalDays;
              particularsRows.push({
                label: `DRIVER ALLOWANCE ${totalDays} DAY(S) @`,
                rate: daRate.toFixed(2),
                amount: daTotal.toFixed(2),
              });
            }

            // Night Allowance Row
            if (Number(trip.nightChargesCharged) > 0) {
              const nightTotal = Number(trip.nightChargesCharged);
              const fallbackNightRate = Number(rc?.nightCharge);
              const roundedUnits =
                fallbackNightRate > 0
                  ? Math.round(nightTotal / fallbackNightRate)
                  : 1;
              const inferredUnits =
                fallbackNightRate > 0 &&
                roundedUnits >= 1 &&
                Math.abs(roundedUnits * fallbackNightRate - nightTotal) < 0.01
                  ? roundedUnits
                  : 1;
              const nightUnits = persistedNightUnits ?? inferredUnits;
              const nightRate = nightTotal / nightUnits;
              particularsRows.push({
                label: `NIGHT ALLOWANCE ${nightUnits} NIGHT(S) @`,
                rate: nightRate.toFixed(2),
                amount: nightTotal.toFixed(2),
              });
            }
          }

          // Incidentals: tolls, parking, state tax, MCD, extra charges
          if (Number(trip.parking) > 0) {
            particularsRows.push({
              label: 'Parking Charges',
              amount: Number(trip.parking).toFixed(2),
            });
          }
          if (Number(trip.toll) > 0) {
            particularsRows.push({
              label: 'Toll Charges',
              amount: Number(trip.toll).toFixed(2),
            });
          }
          if (Number(trip.stateTaxCharged) > 0) {
            particularsRows.push({
              label: 'State Tax',
              amount: Number(trip.stateTaxCharged).toFixed(2),
            });
          }
          if (Number(trip.mcdCharged) > 0) {
            particularsRows.push({
              label: 'MCD Toll',
              amount: Number(trip.mcdCharged).toFixed(2),
            });
          }
          let actualMiscCharges = Number(
            trip.miscChargesCharged || trip.extraCharges || 0,
          );
          if (isFlexibleDuty) {
            const customSum = customParticulars.reduce(
              (s, i) => s + (Number(i.amount) || 0),
              0,
            );
            if (
              flexibleMiscCharges > 0 ||
              Math.abs(actualMiscCharges - customSum) < 0.01
            ) {
              actualMiscCharges = flexibleMiscCharges;
            }
          }

          if (actualMiscCharges > 0) {
            particularsRows.push({
              label: 'Other/Misc Charges',
              amount: actualMiscCharges.toFixed(2),
            });
          }

          // Calculate consolidated Duty Slip subtotal
          const tripSubtotal =
            Number(trip.baseFareCharged || 0) +
            Number(trip.extraKmCharged || 0) +
            Number(trip.toll || 0) +
            Number(trip.parking || 0) +
            Number(trip.stateTaxCharged || 0) +
            Number(trip.mcdCharged || 0) +
            Number(trip.nightChargesCharged || 0) +
            Number(trip.extraHoursCharged || 0) +
            Number(trip.driverAllowance || 0) +
            actualMiscCharges;

          // Duty Slip Total Row
          particularsRows.push({
            label: 'DUTY SLIP TOTAL',
            amount: tripSubtotal.toFixed(2),
          });

          // Normalize all particular labels to avoid \r\n issues
          const particularsWidth = 250; // x=180..430 (5pt buffer before Rate col at 435)
          const numericColWidth = 51;

          const measuredSubRows = particularsRows.map((subRow) => {
            const labelText = normalizeText(subRow.label);
            const subFont =
              subRow.rate ||
              subRow.amount ||
              labelText === 'DUTY SLIP TOTAL'
                ? fontBold
                : fontRegular;
            doc.font(subFont).fontSize(8);
            const labelH = doc.heightOfString(labelText, {
              width: particularsWidth,
            });
            const rateFont = subRow.rate
              ? fitFontSize(subRow.rate, subFont, numericColWidth, 8, 5.5)
              : 8;
            const amountFont = subRow.amount
              ? fitFontSize(subRow.amount, subFont, numericColWidth, 8, 5.5)
              : 8;
            const subH = Math.max(11, labelH + 2.5);
            return {
              ...subRow,
              label: labelText,
              font: subFont,
              rateFont,
              amountFont,
              height: subH,
            };
          });

          // Measure Date / D.S. No. column
          doc.font(fontBold).fontSize(7.5);
          const measuredDateLines = dateLines
            .filter(Boolean)
            .map((rawLine) => {
              const line = normalizeText(rawLine);
              const lineFont = fitFontSize(line, fontBold, 61, 7.5, 5.5);
              doc.font(fontBold).fontSize(lineFont);
              return {
                text: line,
                fontSize: lineFont,
                height: Math.max(
                  9.5,
                  doc.heightOfString(line, { width: 61 }) + 1.5,
                ),
              };
            });
          const dateColHeight =
            4 +
            measuredDateLines.reduce((sum, item) => sum + item.height, 0) +
            4;

          // Measure Vehicle Detail column
          const modelText = normalizeText(vehicleModel).toUpperCase();
          const vehNoText = normalizeText(vehicleNo);
          const modelFont = fitFontSize(modelText, fontBold, 56, 7.5, 5.5);
          doc.font(fontBold).fontSize(modelFont);
          const modelH = Math.max(
            9.5,
            doc.heightOfString(modelText, { width: 56 }),
          );
          const vehNoFont = fitFontSize(vehNoText, fontBold, 56, 7.5, 5.5);
          doc.font(fontBold).fontSize(vehNoFont);
          const vehNoH = Math.max(
            9.5,
            doc.heightOfString(vehNoText, { width: 56 }),
          );
          const vehicleColHeight = 5 + modelH + 2 + vehNoH + 5;

          const particularsTotalHeight = measuredSubRows.reduce(
            (sum, sr) => sum + sr.height,
            0,
          );
          const rowHeight =
            Math.max(
              particularsTotalHeight + 10,
              dateColHeight,
              vehicleColHeight,
            );

          // Determine the bottom limit for this row
          const isLastItem = idx === parsedInvoice.items.length - 1;
          const limit = isLastItem ? 550 : bottomLimit;

          const drawItemChunk = (
            subRowsChunk: typeof measuredSubRows,
            showMeta: boolean,
            isContinuation: boolean,
            chunkHeight: number,
          ) => {
            // Draw Row Contents (Styled Slate outlines and light internal dividers)
            doc.rect(50, currentY, 495, chunkHeight).stroke('#CBD5E1');

            if (!isRefined) {
              doc
                .moveTo(115, currentY)
                .lineTo(115, currentY + chunkHeight)
                .stroke('#F1F5F9');
              doc
                .moveTo(175, currentY)
                .lineTo(175, currentY + chunkHeight)
                .stroke('#F1F5F9');
              doc
                .moveTo(435, currentY)
                .lineTo(435, currentY + chunkHeight)
                .stroke('#F1F5F9');
              doc
                .moveTo(490, currentY)
                .lineTo(490, currentY + chunkHeight)
                .stroke('#F1F5F9');
            }

            if (showMeta) {
              // Date / DS No
              doc.fillColor('#0E1218').font(fontBold);
              let dateY = currentY + 4;
              for (const line of measuredDateLines) {
                doc.fontSize(line.fontSize).text(line.text, 52, dateY, {
                  width: 61,
                  align: 'center',
                });
                dateY += line.height;
              }

              // Vehicle Detail
              doc.font(fontBold).fontSize(modelFont);
              doc.text(modelText, 117, currentY + 5, {
                width: 56,
                align: 'center',
              });
              doc.font(fontBold).fontSize(vehNoFont);
              doc.text(vehNoText, 117, currentY + 5 + modelH + 2, {
                width: 56,
                align: 'center',
              });
            } else if (isContinuation) {
              doc
                .fillColor('#64748B')
                .font(fontRegular)
                .fontSize(7)
                .text('(contd.)', 52, currentY + 5, {
                  width: 61,
                  align: 'center',
                });
            }

            // Particulars
            let particularsY = currentY + 5;
            for (const subRow of subRowsChunk) {
              if (subRow.label === 'DUTY SLIP TOTAL') {
                doc
                  .moveTo(175, particularsY - 2)
                  .lineTo(545, particularsY - 2)
                  .lineWidth(0.5)
                  .stroke('#CBD5E1');
              }

              doc.fillColor(
                subRow.label === 'DUTY SLIP TOTAL' ? primaryColor : '#0E1218',
              );
              doc.font(subRow.font).fontSize(8);
              doc.text(subRow.label, 180, particularsY, {
                width: particularsWidth,
              });

              if (subRow.rate) {
                doc.fontSize(subRow.rateFont).text(subRow.rate, 437, particularsY, {
                  width: numericColWidth,
                  align: 'right',
                  lineBreak: false,
                });
              }
              if (subRow.amount) {
                doc
                  .fontSize(subRow.amountFont)
                  .text(subRow.amount, 492, particularsY, {
                    width: numericColWidth,
                    align: 'right',
                    lineBreak: false,
                  });
              }

              particularsY += subRow.height;
            }

            currentY += chunkHeight;
          };

          const maxFullPageRowH = bottomLimit - tableBodyStartY;
          if (rowHeight <= maxFullPageRowH) {
            // Check Page Overflow (keeps item intact on one page)
            if (currentY > tableBodyStartY && currentY + rowHeight > limit) {
              doc.moveTo(50, currentY).lineTo(545, currentY).stroke('#CBD5E1');
              doc
                .fillColor('#64748B')
                .font(fontBold)
                .fontSize(8)
                .text('Continued........', 450, currentY + 10, {
                  width: 95,
                  align: 'right',
                  lineBreak: false,
                });

              doc.addPage();
              pageNum++;
              tableBodyStartY = drawHeader(pageNum);
              currentY = tableBodyStartY;
            }
            drawItemChunk(measuredSubRows, true, false, rowHeight);
          } else {
            // Very tall item: split its particulars rows cleanly across pages
            let subIdx = 0;
            let isFirstChunk = true;
            while (subIdx < measuredSubRows.length) {
              const availableH = bottomLimit - currentY - 10;
              if (availableH < 40 && currentY > tableBodyStartY) {
                doc.moveTo(50, currentY).lineTo(545, currentY).stroke('#CBD5E1');
                doc
                  .fillColor('#64748B')
                  .font(fontBold)
                  .fontSize(8)
                  .text('Continued........', 450, currentY + 10, {
                    width: 95,
                    align: 'right',
                    lineBreak: false,
                  });

                doc.addPage();
                pageNum++;
                tableBodyStartY = drawHeader(pageNum);
                currentY = tableBodyStartY;
                continue;
              }

              const chunk: typeof measuredSubRows = [];
              let usedH = 0;
              while (subIdx < measuredSubRows.length) {
                const candidate = measuredSubRows[subIdx];
                if (chunk.length > 0 && usedH + candidate.height > availableH) {
                  break;
                }
                chunk.push(candidate);
                usedH += candidate.height;
                subIdx++;
                if (usedH >= availableH) break;
              }

              const chunkHeight = isFirstChunk
                ? Math.max(usedH + 10, dateColHeight, vehicleColHeight)
                : usedH + 10;

              drawItemChunk(chunk, isFirstChunk, !isFirstChunk, chunkHeight);
              isFirstChunk = false;

              if (subIdx < measuredSubRows.length) {
                doc.moveTo(50, currentY).lineTo(545, currentY).stroke('#CBD5E1');
                doc
                  .fillColor('#64748B')
                  .font(fontBold)
                  .fontSize(8)
                  .text('Continued........', 450, currentY + 10, {
                    width: 95,
                    align: 'right',
                    lineBreak: false,
                  });

                doc.addPage();
                pageNum++;
                tableBodyStartY = drawHeader(pageNum);
                currentY = tableBodyStartY;
              }
            }
          }
        }
      }

      // Pre-calculate Footer Summary, Grand Total, Terms & Signature heights so nothing overflows the page
      const discountVal = Number((parsedInvoice as any).discount || 0);
      const hasDiscount = discountVal > 0;
      const isRcm = !!parsedInvoice.isRcm;

      const totalSlipsEnclosed = parsedInvoice.items.length;
      let amountColSum = 0;
      let tollParkingTaxSum = 0;
      for (const item of parsedInvoice.items) {
        const trip = item.trip;
        if (!trip) continue;
        amountColSum +=
          Number(trip.baseFareCharged || 0) +
          Number(trip.extraKmCharged || 0) +
          Number(trip.extraHoursCharged || 0) +
          Number(trip.driverAllowance || 0) +
          Number(trip.nightChargesCharged || 0);

        tollParkingTaxSum +=
          Number(trip.toll || 0) +
          Number(trip.parking || 0) +
          Number(trip.stateTaxCharged || 0) +
          Number(trip.mcdCharged || 0) +
          Number(trip.miscChargesCharged || trip.extraCharges || 0);
      }

      // Measure bank details heights
      const bankLeftW = 130;
      const bankRightW = 155; // x=190..345 (5pt buffer before x=350)
      const acNameText = `A/c Name: ${normalizeText(bankAccountHolder)}`;
      const bankNameText = `Bank Name: ${normalizeText(bankName)}`;
      const acNoText = `A/c No: ${normalizeText(bankAccountNo)}`;
      const ifscText = `IFSC: ${normalizeText(bankIfsc)}`;
      const branchText = `Branch: ${normalizeText(bankBranch)}`;

      doc.font(fontRegular).fontSize(7.5);
      const bankLeft1H = showBank
        ? doc.heightOfString(acNameText, { width: bankLeftW })
        : 0;
      const bankLeft2H = showBank
        ? doc.heightOfString(bankNameText, { width: bankLeftW })
        : 0;
      const bankRight1H = showBank
        ? doc.heightOfString(acNoText, { width: bankRightW })
        : 0;
      const bankRight2H = showBank
        ? doc.heightOfString(ifscText, { width: bankRightW })
        : 0;
      const bankRight3H = showBank
        ? doc.heightOfString(branchText, { width: bankRightW })
        : 0;

      const bankStartRelY = 25;
      const bankBottomRelY = showBank
        ? Math.max(
            bankStartRelY + bankLeft1H + 2 + bankLeft2H,
            bankStartRelY + bankRight1H + 2 + bankRight2H + 2 + bankRight3H,
          ) + 4
        : 18;

      // Measure RCM text heights if applicable
      let rcmBreakupText = '';
      const rcmNoticeText =
        'RCM: As per Notification No. 22/2019-Central Tax (Rate), GST is payable by the recipient.';
      let rcmNoticeRelY = Math.max(57, bankBottomRelY);
      let rcmBreakupRelY = rcmNoticeRelY + 11;
      let leftSummaryH = bankBottomRelY;

      if (isRcm) {
        const cgstRate = Number(parsedInvoice.cgstRate || 0);
        const sgstRate = Number(parsedInvoice.sgstRate || 0);
        const igstRate = Number(parsedInvoice.igstRate || 0);
        const subtotal = Number(parsedInvoice.subtotal || amountColSum || 0);

        let cgstAmt = Number(parsedInvoice.cgstAmount || 0);
        let sgstAmt = Number(parsedInvoice.sgstAmount || 0);
        let igstAmt = Number(parsedInvoice.igstAmount || 0);

        if (cgstAmt === 0 && cgstRate > 0) {
          cgstAmt = (subtotal * cgstRate) / 100;
        }
        if (sgstAmt === 0 && sgstRate > 0) {
          sgstAmt = (subtotal * sgstRate) / 100;
        }
        if (igstAmt === 0 && igstRate > 0) {
          igstAmt = (subtotal * igstRate) / 100;
        }

        let totalTaxAmt = Number(parsedInvoice.totalTax || 0);
        if (totalTaxAmt === 0) {
          totalTaxAmt = cgstAmt + sgstAmt + igstAmt;
        }
        if (totalTaxAmt === 0) {
          const defaultCgst = (subtotal * 2.5) / 100;
          const defaultSgst = (subtotal * 2.5) / 100;
          cgstAmt = defaultCgst;
          sgstAmt = defaultSgst;
          totalTaxAmt = defaultCgst + defaultSgst;
        }

        if (igstRate > 0 || (igstAmt > 0 && cgstAmt === 0)) {
          const rateStr = igstRate || 5;
          rcmBreakupText = `IGST( @ ${rateStr} % ) : ${igstAmt.toFixed(2)}    Total : ${totalTaxAmt.toFixed(2)}`;
        } else {
          const cRateStr = cgstRate || 2.5;
          const sRateStr = sgstRate || 2.5;
          rcmBreakupText = `CGST( @ ${cRateStr} % ) : ${cgstAmt.toFixed(2)}    SGST( @ ${sRateStr} % ) : ${sgstAmt.toFixed(2)}    Total : ${totalTaxAmt.toFixed(2)}`;
        }

        doc.font(fontBold).fontSize(6.5);
        const rcmNoticeH = doc.heightOfString(rcmNoticeText, { width: 290 });
        rcmBreakupRelY = rcmNoticeRelY + rcmNoticeH + 3;
        doc.font(fontBold).fontSize(7);
        const rcmBreakupH = rcmBreakupText
          ? doc.heightOfString(rcmBreakupText, { width: 290 })
          : 0;
        leftSummaryH = rcmBreakupRelY + rcmBreakupH + 6;
      }

      // Measure right summary lines
      let rightSummaryLineCount = 2; // TOTAL AMOUNT + Parking/TollTax Detail
      if (hasDiscount) rightSummaryLineCount += 1;
      if (!isRcm) {
        if (Number(parsedInvoice.cgstAmount) > 0) rightSummaryLineCount += 2;
        else if (Number(parsedInvoice.igstAmount) > 0)
          rightSummaryLineCount += 1;
      }
      const rightSummaryH = 5 + rightSummaryLineCount * 12 + 6;
      const summaryBoxHeight = Math.max(
        hasDiscount ? 94 : 82,
        leftSummaryH,
        rightSummaryH,
      );

      // Measure Grand Total & Amount in Words Box
      const paidAmountVal = Number(parsedInvoice.paidAmount || 0);
      const dueAmountVal = Number(parsedInvoice.dueAmount || 0);
      const hasPayment = paidAmountVal > 0;
      const grandTotal = Number(parsedInvoice.totalAmount);
      const amountInWords = numberToWords(grandTotal);
      doc.font(fontBold).fontSize(7.5);
      const wordsHeight = doc.heightOfString(amountInWords, { width: 285 });
      const totalBoxHeight = Math.max(
        hasPayment ? 42 : 30,
        wordsHeight + 16,
      );

      // Measure Terms & Conditions and Signature heights
      const customTerms = normalizeText(
        tenant?.termsAndConditions ||
          'E. & O.E. Subject to Delhi Jurisdiction.\n' +
            'Our Responsibility of the signed duty slip resets till we handover them to you with the bill.\n' +
            'Interest chargable on bills not paid on presentation @ 18% p.a.\n' +
            'Passengers Tax, Toll tax, Interstate taxes, Car parking Etc. will be charged on actual basis on production of receipts.\n' +
            'GST, if Applicable will be charged extra. A subsequent bill will be issued for the same.\n' +
            'In case of discrepancy , Kindly return the bill for necessary correction within 10 days or it shall be treated as O.K. and you shall be liable to pay the full amount.',
      );
      doc.font(fontRegular).fontSize(7.5);
      const termsTextH = showTerms
        ? doc.heightOfString(customTerms, { width: 330, lineGap: 1.5 })
        : 0;
      const termsBlockH = showTerms ? 12 + termsTextH + 4 : 0;

      const sigCompanyName = normalizeText(companyName).toUpperCase();
      const sigNameFont = fitFontSize(sigCompanyName, fontBold, 150, 9, 6.5);
      doc.font(fontBold).fontSize(sigNameFont);
      const sigNameH = doc.heightOfString(sigCompanyName, { width: 150 });
      const sigImageRelY = 5 + sigNameH + 6;
      const sigAuthRelY = sigImageRelY + 48 + 7;
      const sigBlockH = sigAuthRelY + 12;

      const combinedFooterH =
        summaryBoxHeight + totalBoxHeight + 5 + Math.max(termsBlockH, sigBlockH);
      const upperFooterH = summaryBoxHeight + totalBoxHeight;

      // Ensure footer fits on current page; otherwise move cleanly to next page
      if (
        currentY > tableBodyStartY &&
        currentY + combinedFooterH > footerSafeBottomY
      ) {
        doc.moveTo(50, currentY).lineTo(545, currentY).stroke('#CBD5E1');
        doc
          .fillColor('#64748B')
          .font(fontBold)
          .fontSize(8)
          .text('Continued........', 450, currentY + 10, {
            width: 95,
            align: 'right',
            lineBreak: false,
          });
        doc.addPage();
        pageNum++;
        tableBodyStartY = drawHeader(pageNum);
        currentY = tableBodyStartY;
      }

      // Fill remaining space with standard grid till targetY to keep a neat look
      const fillerTargetY = Math.min(
        550,
        Math.max(tableBodyStartY, footerSafeBottomY - combinedFooterH),
      );
      if (currentY < fillerTargetY) {
        const remainingH = fillerTargetY - currentY;
        doc.rect(50, currentY, 495, remainingH).stroke('#CBD5E1');
        if (!isRefined) {
          doc
            .moveTo(115, currentY)
            .lineTo(115, fillerTargetY)
            .stroke('#F1F5F9');
          doc
            .moveTo(175, currentY)
            .lineTo(175, fillerTargetY)
            .stroke('#F1F5F9');
          doc
            .moveTo(435, currentY)
            .lineTo(435, fillerTargetY)
            .stroke('#F1F5F9');
          doc
            .moveTo(490, currentY)
            .lineTo(490, fillerTargetY)
            .stroke('#F1F5F9');
        }
        currentY = fillerTargetY;
      }

      // If a huge single item pushed currentY too far down for even the upper footer, break page
      if (
        currentY > tableBodyStartY &&
        currentY + upperFooterH > footerSafeBottomY
      ) {
        doc.addPage();
        pageNum++;
        tableBodyStartY = drawHeader(pageNum);
        currentY = tableBodyStartY;
      }

      // Calculations Footer Summary Section (Starts at currentY)
      const footerY = currentY;
      doc.rect(50, footerY, 495, summaryBoxHeight).stroke('#CBD5E1');
      doc
        .moveTo(350, footerY)
        .lineTo(350, footerY + summaryBoxHeight)
        .stroke('#CBD5E1');

      doc.fillColor(primaryColor).font(fontBold).fontSize(8.5);
      doc.text('TOTAL DUTY SLIP ENCLOSE', 55, footerY + 5, {
        width: 155,
        lineBreak: false,
      });
      doc.fillColor('#0E1218').text(`${totalSlipsEnclosed}`, 215, footerY + 5, {
        width: 125,
        lineBreak: false,
      });

      const summaryValX = 472;
      const summaryValW = 68;
      const summaryLabelW = 115;

      let summaryRightY = footerY + 5;
      const totalAmountStr = amountColSum.toFixed(2);
      doc.fillColor(primaryColor).font(fontBold).fontSize(8.5);
      doc.text('TOTAL AMOUNT', 355, summaryRightY, {
        width: summaryLabelW,
        lineBreak: false,
      });
      const totalAmountFont = fitFontSize(
        totalAmountStr,
        fontBold,
        summaryValW,
        8.5,
        6,
      );
      doc.fillColor('#0E1218').fontSize(totalAmountFont).text(
        totalAmountStr,
        summaryValX,
        summaryRightY,
        {
          width: summaryValW,
          align: 'right',
          lineBreak: false,
        },
      );
      summaryRightY += 12;

      if (hasDiscount) {
        const discountStr = `- ${discountVal.toFixed(2)}`;
        doc.fillColor('#DC2626').fontSize(8.5).text(
          'LESS: DISCOUNT',
          355,
          summaryRightY,
          { width: summaryLabelW, lineBreak: false },
        );
        const discountFont = fitFontSize(
          discountStr,
          fontBold,
          summaryValW,
          8.5,
          6,
        );
        doc.fillColor('#DC2626').fontSize(discountFont).text(
          discountStr,
          summaryValX,
          summaryRightY,
          {
            width: summaryValW,
            align: 'right',
            lineBreak: false,
          },
        );
        summaryRightY += 12;
      }

      // Render Bank Details inside the summary box on the left
      if (showBank) {
        doc
          .fillColor(primaryColor)
          .fontSize(8)
          .font(fontBold)
          .text('BANK DETAILS:', 55, footerY + 15, {
            width: 130,
            lineBreak: false,
          });
        doc.fillColor('#0E1218').font(fontRegular).fontSize(7.5);
        doc.text(acNameText, 55, footerY + bankStartRelY, {
          width: bankLeftW,
        });
        doc.text(
          bankNameText,
          55,
          footerY + bankStartRelY + bankLeft1H + 2,
          { width: bankLeftW },
        );
        doc.text(acNoText, 190, footerY + bankStartRelY, {
          width: bankRightW,
        });
        doc.text(
          ifscText,
          190,
          footerY + bankStartRelY + bankRight1H + 2,
          { width: bankRightW },
        );
        doc.text(
          branchText,
          190,
          footerY + bankStartRelY + bankRight1H + 2 + bankRight2H + 2,
          { width: bankRightW },
        );
      }

      if (isRcm) {
        doc
          .fillColor('#E11D48')
          .fontSize(6.5)
          .font(fontBold)
          .text(rcmNoticeText, 55, footerY + rcmNoticeRelY, { width: 290 });

        if (rcmBreakupText) {
          doc
            .fillColor('#0E1218')
            .fontSize(7)
            .font(fontBold)
            .text(rcmBreakupText, 55, footerY + rcmBreakupRelY, {
              width: 290,
            });
        }
      }

      const tollParkingStr = tollParkingTaxSum.toFixed(2);
      doc
        .fillColor(primaryColor)
        .font(fontBold)
        .fontSize(8.5)
        .text('Parking/TollTax Detail', 355, summaryRightY, {
          width: summaryLabelW,
          lineBreak: false,
        });
      const tollFont = fitFontSize(
        tollParkingStr,
        fontBold,
        summaryValW,
        8.5,
        6,
      );
      doc
        .fillColor('#0E1218')
        .fontSize(tollFont)
        .text(tollParkingStr, summaryValX, summaryRightY, {
          width: summaryValW,
          align: 'right',
          lineBreak: false,
        });
      summaryRightY += 12;

      // GST rows (only rendered inside summary box for non-RCM invoices)
      if (!isRcm) {
        let gstLineY = summaryRightY;
        if (Number(parsedInvoice.cgstAmount) > 0) {
          const cgstStr = Number(parsedInvoice.cgstAmount).toFixed(2);
          doc
            .fillColor(primaryColor)
            .fontSize(8.5)
            .text(`CGST( @ ${Number(parsedInvoice.cgstRate)} % )`, 355, gstLineY, {
              width: summaryLabelW,
              lineBreak: false,
            });
          doc
            .fillColor('#0E1218')
            .fontSize(fitFontSize(cgstStr, fontBold, summaryValW, 8.5, 6))
            .text(cgstStr, summaryValX, gstLineY, {
              width: summaryValW,
              align: 'right',
              lineBreak: false,
            });
          gstLineY += 12;

          const sgstStr = Number(parsedInvoice.sgstAmount).toFixed(2);
          doc
            .fillColor(primaryColor)
            .fontSize(8.5)
            .text(`SGST( @ ${Number(parsedInvoice.sgstRate)} % )`, 355, gstLineY, {
              width: summaryLabelW,
              lineBreak: false,
            });
          doc
            .fillColor('#0E1218')
            .fontSize(fitFontSize(sgstStr, fontBold, summaryValW, 8.5, 6))
            .text(sgstStr, summaryValX, gstLineY, {
              width: summaryValW,
              align: 'right',
              lineBreak: false,
            });
        } else if (Number(parsedInvoice.igstAmount) > 0) {
          const igstStr = Number(parsedInvoice.igstAmount).toFixed(2);
          doc
            .fillColor(primaryColor)
            .fontSize(8.5)
            .text(`IGST( @ ${Number(parsedInvoice.igstRate)} % )`, 355, gstLineY, {
              width: summaryLabelW,
              lineBreak: false,
            });
          doc
            .fillColor('#0E1218')
            .fontSize(fitFontSize(igstStr, fontBold, summaryValW, 8.5, 6))
            .text(igstStr, summaryValX, gstLineY, {
              width: summaryValW,
              align: 'right',
              lineBreak: false,
            });
        }
      }

      // Grand Total & Payment Breakdown Box
      const totalBoxY = footerY + summaryBoxHeight;
      doc.rect(50, totalBoxY, 495, totalBoxHeight).stroke('#CBD5E1');
      doc
        .moveTo(350, totalBoxY)
        .lineTo(350, totalBoxY + totalBoxHeight)
        .stroke('#CBD5E1');

      // Amount in words
      doc.fillColor('#475569').font(fontBold).fontSize(7.5);
      doc.text(amountInWords, 55, totalBoxY + 8, { width: 285 });

      const grandTotalStr = grandTotal.toFixed(2);
      if (hasPayment) {
        const paidStr = `-${paidAmountVal.toFixed(2)}`;
        const dueStr = dueAmountVal.toFixed(2);
        // Draw Payment Breakdown (Total Amount, Less: Received, Balance Due)
        doc.fillColor(primaryColor).fontSize(7.5).font(fontBold);
        doc.text('TOTAL AMOUNT:', 355, totalBoxY + 5, {
          width: summaryLabelW,
          lineBreak: false,
        });
        doc
          .fillColor('#0F172A')
          .fontSize(fitFontSize(grandTotalStr, fontBold, summaryValW, 7.5, 5.5))
          .text(grandTotalStr, summaryValX, totalBoxY + 5, {
            width: summaryValW,
            align: 'right',
            lineBreak: false,
          });

        doc.fillColor('#15803D').fontSize(7.5).font(fontBold);
        doc.text('LESS: RECEIVED:', 355, totalBoxY + 16, {
          width: summaryLabelW,
          lineBreak: false,
        });
        doc
          .fontSize(fitFontSize(paidStr, fontBold, summaryValW, 7.5, 5.5))
          .text(paidStr, summaryValX, totalBoxY + 16, {
            width: summaryValW,
            align: 'right',
            lineBreak: false,
          });

        doc
          .moveTo(350, totalBoxY + 27)
          .lineTo(545, totalBoxY + 27)
          .stroke('#CBD5E1');

        doc
          .fillColor(dueAmountVal > 0 ? '#B91C1C' : '#15803D')
          .fontSize(8.5)
          .font(fontBold);
        doc.text(
          dueAmountVal > 0 ? 'BALANCE DUE:' : 'NET DUE (PAID):',
          355,
          totalBoxY + 30,
          { width: summaryLabelW, lineBreak: false },
        );
        doc
          .fontSize(fitFontSize(dueStr, fontBold, summaryValW, 8.5, 6))
          .text(dueStr, summaryValX, totalBoxY + 30, {
            width: summaryValW,
            align: 'right',
            lineBreak: false,
          });
      } else {
        const netFont = fitFontSize(grandTotalStr, fontBold, summaryValW, 9, 6);
        const netTextY = totalBoxY + Math.max(10, (totalBoxHeight - 9) / 2);
        if (isRefined) {
          doc.rect(350, totalBoxY, 195, totalBoxHeight).fill(primaryColor);
          doc
            .fillColor('#FFFFFF')
            .fontSize(9)
            .font(fontBold)
            .text('NET AMOUNT', 355, netTextY, {
              width: summaryLabelW,
              lineBreak: false,
            });
          doc
            .fontSize(netFont)
            .text(grandTotalStr, summaryValX, netTextY, {
              width: summaryValW,
              align: 'right',
              lineBreak: false,
            });
        } else {
          doc
            .fillColor(primaryColor)
            .fontSize(9)
            .font(fontBold)
            .text('NET AMOUNT', 355, netTextY, {
              width: summaryLabelW,
              lineBreak: false,
            });
          doc
            .fontSize(netFont)
            .text(grandTotalStr, summaryValX, netTextY, {
              width: summaryValW,
              align: 'right',
              lineBreak: false,
            });
        }
      }

      // Terms & Conditions and Signature
      let termsY = totalBoxY + totalBoxHeight + 5;
      if (termsY + Math.max(termsBlockH, sigBlockH) > footerSafeBottomY) {
        doc.addPage();
        pageNum++;
        tableBodyStartY = drawHeader(pageNum);
        termsY = tableBodyStartY + 10;
      }

      if (showTerms) {
        doc
          .fillColor(primaryColor)
          .font(fontBold)
          .fontSize(8.5)
          .text('Terms & Condition', 55, termsY, {
            width: 330,
            lineBreak: false,
          });
        doc
          .fillColor('#0E1218')
          .font(fontRegular)
          .fontSize(7.5)
          .text(customTerms, 55, termsY + 12, { width: 330, lineGap: 1.5 });
      }

      // Company Signature Title
      doc
        .fillColor(primaryColor)
        .font(fontBold)
        .fontSize(sigNameFont)
        .text(sigCompanyName, 395, termsY + 5, {
          align: 'center',
          width: 150,
        });

      // In place of bank details show digital signature of tenant
      if (signatureBuffer) {
        try {
          doc.image(signatureBuffer, 390, termsY + sigImageRelY, {
            width: 150,
            height: 48,
            fit: [150, 48],
          });
        } catch (e) {
          console.warn('Failed to draw signature image:', e);
          doc.rect(390, termsY + sigImageRelY, 150, 48).stroke('#CBD5E1');
          doc
            .fillColor('#94A3B8')
            .fontSize(8)
            .font(fontRegular)
            .text('Digital Signature', 390, termsY + sigImageRelY + 18, {
              align: 'center',
              width: 150,
            });
        }
      } else {
        doc.rect(390, termsY + sigImageRelY, 150, 48).stroke('#CBD5E1');
        doc
          .fillColor('#94A3B8')
          .fontSize(8)
          .font(fontRegular)
          .text('Sign Here', 390, termsY + sigImageRelY + 18, {
            align: 'center',
            width: 150,
          });
      }

      doc
        .fillColor(primaryColor)
        .font(fontBold)
        .fontSize(8.5)
        .text('Authorized Signatory', 390, termsY + sigAuthRelY, {
          align: 'center',
          width: 150,
          lineBreak: false,
        });

      doc.end();
    });
  }
}
function numberToWords(num: number): string {
  const a = [
    '',
    'one ',
    'two ',
    'three ',
    'four ',
    'five ',
    'six ',
    'seven ',
    'eight ',
    'nine ',
    'ten ',
    'eleven ',
    'twelve ',
    'thirteen ',
    'fourteen ',
    'fifteen ',
    'sixteen ',
    'seventeen ',
    'eighteen ',
    'nineteen ',
  ];
  const b = [
    '',
    '',
    'twenty',
    'thirty',
    'forty',
    'fifty',
    'sixty',
    'seventy',
    'eighty',
    'ninety',
  ];

  if (num === 0) return 'zero';

  let str = '';
  const crore = Math.floor(num / 10000000);
  num %= 10000000;
  const lakh = Math.floor(num / 100000);
  num %= 100000;
  const thousand = Math.floor(num / 1000);
  num %= 1000;
  const hundred = Math.floor(num / 100);
  num %= 100;

  const tens = Math.floor(num);
  const paise = Math.round((num - tens) * 100);

  const convertTens = (n: number) => {
    if (n < 20) return a[n];
    return b[Math.floor(n / 10)] + ' ' + a[n % 10];
  };

  if (crore > 0) {
    str += convertTens(crore) + 'crore ';
  }
  if (lakh > 0) {
    str += convertTens(lakh) + 'lakh ';
  }
  if (thousand > 0) {
    str += convertTens(thousand) + 'thousand ';
  }
  if (hundred > 0) {
    str += convertTens(hundred) + 'hundred ';
  }
  if (tens > 0) {
    if (str !== '') str += 'and ';
    str += convertTens(tens);
  }

  str = str.trim();

  let result = 'RUPEES ' + str.toUpperCase();
  if (paise > 0) {
    result += ' AND ' + convertTens(paise).trim().toUpperCase() + ' PAISE';
  }
  result += ' ONLY';
  return result;
}
