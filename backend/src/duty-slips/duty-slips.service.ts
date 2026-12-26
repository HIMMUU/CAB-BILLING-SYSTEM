import {
  ConflictException,
  Injectable,
  NotFoundException,
  BadRequestException,
  Logger,
  Optional,
} from '@nestjs/common';
import * as path from 'path';
import * as fs from 'fs';
import { PrismaService } from '../prisma/prisma.service';
import { TenantContextService } from '../common/context/tenant-context.service';
import { syncTripFromDutySlipInTx } from '../invoices/invoice-calc.util';
import { CreateDutySlipDto } from './dto/create-duty-slip.dto';
import { UpdateDutySlipDto } from './dto/update-duty-slip.dto';
import {
  DutySlipStatus,
  BookingStatus,
  AssignmentStatus,
  DriverStatus,
  VehicleStatus,
} from '@prisma/client';
import PDFDocument from 'pdfkit';

@Injectable()
export class DutySlipsService {
  private readonly logger = new Logger(DutySlipsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly tenantContext?: TenantContextService,
  ) {}

  async create(dto: CreateDutySlipDto) {
    const bookingId = dto.bookingId;
    const employeeId = dto.employeeId;

    if (!bookingId) {
      // Create Duty Slip WITHOUT booking (Direct Duty Slip)
      let customer =
        dto.customerId && dto.customerId !== 'MANUAL'
          ? await this.prisma.customer.findUnique({
              where: { id: dto.customerId },
            })
          : null;

      const tenantId =
        customer?.tenantId ||
        this.tenantContext?.getTenantId() ||
        (await this.prisma.tenant.findFirst())?.id;

      if (!tenantId) throw new NotFoundException('Tenant not found');

      if (!customer) {
        const cName = dto.manualCustomerName?.trim() || 'Direct Customer';

        let existing = await this.prisma.customer.findFirst({
          where: { tenantId, name: cName },
        });
        if (!existing) {
          const defaultCustPhone =
            '0000-' +
            Date.now().toString().slice(-6) +
            Math.floor(100 + Math.random() * 900);
          try {
            existing = await this.prisma.customer.create({
              data: {
                tenantId,
                name: cName,
                phone: defaultCustPhone,
                billingAddress: 'Direct Walk-in',
              },
            });
          } catch (err: any) {
            if (err.code === 'P2002') {
              existing = await this.prisma.customer.findFirst({
                where: { tenantId, name: cName },
              });
              if (!existing) {
                existing = await this.prisma.customer.findFirst({
                  where: { tenantId },
                });
              }
            } else {
              throw err;
            }
          }
        }
        customer = existing;
      }

      if (!customer) {
        throw new BadRequestException('Unable to resolve or create customer');
      }

      let driver =
        dto.driverId && dto.driverId !== 'MANUAL'
          ? await this.prisma.driver.findUnique({ where: { id: dto.driverId } })
          : null;

      if (!driver) {
        const dName = dto.manualDriverName?.trim() || 'External Driver';
        const cleanPhone = dto.manualDriverPhone?.trim();

        // 1. Check if driver exists by mobile first (unique constraint is on tenantId + mobile)
        let existing: any = null;
        if (cleanPhone) {
          existing = await this.prisma.driver.findFirst({
            where: { tenantId, mobile: cleanPhone },
          });
        }

        // 2. If not found by mobile, check by name
        if (!existing && dName && dName !== 'External Driver') {
          existing = await this.prisma.driver.findFirst({
            where: { tenantId, name: dName },
          });
        }

        // 3. If still not found, create new driver with conflict resilience
        if (!existing) {
          const defaultExpiry = new Date();
          defaultExpiry.setFullYear(defaultExpiry.getFullYear() + 5);
          const dPhone =
            cleanPhone ||
            (
              'EXT-' +
              Date.now().toString().slice(-8) +
              Math.floor(100 + Math.random() * 900)
            ).slice(0, 20);
          const licNum = (
            'EXT-' +
            Date.now().toString().slice(-8) +
            Math.floor(100 + Math.random() * 900)
          ).slice(0, 50);

          try {
            existing = await this.prisma.driver.create({
              data: {
                tenantId,
                name: dName,
                mobile: dPhone,
                licenseNumber: licNum,
                licenseExpiry: defaultExpiry,
                address: 'External / Ad-hoc Driver',
                emergencyContact: '0000000000',
              },
            });
          } catch (err: any) {
            if (err.code === 'P2002') {
              // Unique constraint failed on (tenant_id, mobile) or (tenant_id, license_number)
              if (cleanPhone) {
                existing = await this.prisma.driver.findFirst({
                  where: { tenantId, mobile: cleanPhone },
                });
              }
              if (!existing) {
                const retryPhone = (
                  'EXT-' +
                  Date.now().toString().slice(-8) +
                  Math.floor(1000 + Math.random() * 9000)
                ).slice(0, 20);
                const retryLic = (
                  'EXT-' +
                  Date.now().toString().slice(-8) +
                  Math.floor(1000 + Math.random() * 9000)
                ).slice(0, 50);

                existing = await this.prisma.driver.create({
                  data: {
                    tenantId,
                    name: dName,
                    mobile: retryPhone,
                    licenseNumber: retryLic,
                    licenseExpiry: defaultExpiry,
                    address: 'External / Ad-hoc Driver',
                    emergencyContact: '0000000000',
                  },
                });
              }
            } else {
              throw err;
            }
          }
        }
        driver = existing;
      }

      if (!driver) {
        throw new BadRequestException('Unable to resolve or create driver');
      }

      let vehicle =
        dto.vehicleId && dto.vehicleId !== 'MANUAL'
          ? await this.prisma.vehicle.findUnique({
              where: { id: dto.vehicleId },
            })
          : null;

      if (!vehicle) {
        const vNum =
          dto.manualVehicleNumber?.trim().toUpperCase() ||
          (
            'EXT-CAB-' +
            Date.now().toString().slice(-6) +
            Math.floor(100 + Math.random() * 900)
          ).slice(0, 50);
        const vModel = dto.manualVehicleModel?.trim() || 'Standard Cab';
        let existing = await this.prisma.vehicle.findFirst({
          where: { tenantId, vehicleNumber: vNum },
        });
        if (!existing) {
          const defaultExpiry = new Date();
          defaultExpiry.setFullYear(defaultExpiry.getFullYear() + 5);

          try {
            existing = await this.prisma.vehicle.create({
              data: {
                tenantId,
                vehicleNumber: vNum,
                model: vModel,
                vehicleType: dto.carGroup?.trim() || 'Sedan',
                seatingCapacity: 4,
                registrationDate: new Date(),
                insuranceExpiry: defaultExpiry,
                fitnessExpiry: defaultExpiry,
                permitExpiry: defaultExpiry,
              },
            });
          } catch (err: any) {
            if (err.code === 'P2002') {
              existing = await this.prisma.vehicle.findFirst({
                where: { tenantId, vehicleNumber: vNum },
              });
              if (!existing) {
                const fallbackVNum = (
                  'EXT-' +
                  Date.now().toString().slice(-6) +
                  Math.floor(100 + Math.random() * 900)
                ).slice(0, 50);
                existing = await this.prisma.vehicle.create({
                  data: {
                    tenantId,
                    vehicleNumber: fallbackVNum,
                    model: vModel,
                    vehicleType: dto.carGroup?.trim() || 'Sedan',
                    seatingCapacity: 4,
                    registrationDate: new Date(),
                    insuranceExpiry: defaultExpiry,
                    fitnessExpiry: defaultExpiry,
                    permitExpiry: defaultExpiry,
                  },
                });
              }
            } else {
              throw err;
            }
          }
        }
        vehicle = existing;
      }

      if (!vehicle) {
        throw new BadRequestException('Unable to resolve or create vehicle');
      }

      const tenant = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
      });

      const bkPrefix =
        tenant?.bookingPrefix !== undefined ? tenant.bookingPrefix : 'BK-2026-';
      const bkStart = tenant?.bookingStartingNumber || 1001;
      const countBookings = await this.prisma.booking.count({
        where: { tenantId },
      });
      let bookingNumber = '';
      let isUnique = false;
      let currentBkVal = countBookings + bkStart;
      while (!isUnique) {
        bookingNumber = `${bkPrefix}${currentBkVal}`;
        const existing = await this.prisma.booking.findFirst({
          where: { tenantId, bookingNumber },
        });
        if (!existing) {
          isUnique = true;
        } else {
          currentBkVal++;
        }
      }

      const rTime = new Date(dto.reportingTime);
      const pickupTime = `${String(rTime.getHours()).padStart(2, '0')}:${String(rTime.getMinutes()).padStart(2, '0')}`;

      // Create Booking + Assignment + DutySlip inside a single transaction
      const result = await this.prisma.$transaction(async (tx) => {
        const newBooking = await tx.booking.create({
          data: {
            tenantId,
            bookingNumber,
            customerId: customer.id,
            pickupLocation: dto.pickupLocation || 'Direct Duty Slip Pickup',
            dropLocation: dto.dropLocation || 'Direct Duty Slip Drop',
            pickupDate: new Date(dto.reportingTime),
            pickupTime,
            tripType: (dto.tripType as any) || 'LOCAL',
            vehicleTypeRequired: vehicle.vehicleType,
            status: BookingStatus.ASSIGNED,
            employeeId: dto.employeeId,
            guestName: dto.guestName || dto.manualCustomerName,
            guestSalutation: dto.guestSalutation,
            bookingBy: dto.bookingBy,
            remarks: dto.remarks,
          } as any,
        });

        const newAssignment = await tx.assignment.create({
          data: {
            tenantId,
            bookingId: newBooking.id,
            driverId: driver.id,
            vehicleId: vehicle.id,
            status: 'ACTIVE',
          } as any,
        });

        // Set driver and vehicle as ON_TRIP
        await tx.driver.update({
          where: { id: driver.id },
          data: { status: 'ON_TRIP' as any },
        });

        await tx.vehicle.update({
          where: { id: vehicle.id },
          data: { status: 'ON_TRIP' as any },
        });

        // Generate unique duty slip number
        const dsPrefix =
          tenant?.dutySlipPrefix !== undefined
            ? tenant.dutySlipPrefix
            : 'DS-2026-';
        const dsStart = tenant?.dutySlipStartingNumber || 1001;
        const countSlips = await tx.dutySlip.count({
          where: { tenantId },
        });
        let dutySlipNumber = '';
        let isUniqueSlip = false;
        let currentDsVal = countSlips + dsStart;
        while (!isUniqueSlip) {
          dutySlipNumber = `${dsPrefix}${currentDsVal}`;
          const existing = await tx.dutySlip.findFirst({
            where: { tenantId, dutySlipNumber },
          });
          if (!existing) {
            isUniqueSlip = true;
          } else {
            currentDsVal++;
          }
        }

        const newSlip = await tx.dutySlip.create({
          data: {
            tenantId,
            dutySlipNumber,
            bookingId: newBooking.id,
            driverId: driver.id,
            vehicleId: vehicle.id,
            reportingTime: new Date(dto.reportingTime),
            startKm: dto.startKm,
            status: DutySlipStatus.DRAFT,
            employeeId: dto.employeeId,
            guestName: dto.guestName || dto.manualCustomerName,
            guestSalutation: dto.guestSalutation,
            carGroup: dto.carGroup || vehicle.vehicleType,
            rateCardId: dto.rateCardId,
            billingMode: dto.billingMode,
            baseFare: dto.baseFare !== undefined ? dto.baseFare : undefined,
            extraKmRate: dto.extraKmRate !== undefined ? dto.extraKmRate : undefined,
            extraHourRate: dto.extraHourRate !== undefined ? dto.extraHourRate : undefined,
            packageKm: dto.packageKm !== undefined ? dto.packageKm : undefined,
            packageHours: dto.packageHours !== undefined ? dto.packageHours : undefined,
            remarks: dto.remarks,
            pricingSnapshot: dto.pricingSnapshot || undefined,
          } as any,
        });

        return newSlip;
      });

      // Refetch with relations
      return this.prisma.dutySlip.findUnique({
        where: { id: result.id },
        include: {
          booking: { include: { customer: true } },
          driver: true,
          vehicle: true,
          trip: {
            select: {
              id: true,
              totalAmount: true,
              invoiceItems: {
                select: {
                  invoiceId: true,
                  invoice: {
                    select: {
                      id: true,
                      invoiceNumber: true,
                      status: true,
                    },
                  },
                },
              },
            },
          },
        },
      });
    }

    // 1. Fetch target booking
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
    });
    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    // 2. Verify booking is ASSIGNED (must have driver/vehicle assignment)
    if (booking.status !== BookingStatus.ASSIGNED) {
      throw new BadRequestException(
        'A duty slip can only be created for an ASSIGNED booking. Please assign resources first.',
      );
    }

    // 3. Check if duty slip already exists for this booking
    const existingSlip = await this.prisma.dutySlip.findUnique({
      where: { bookingId },
    });
    if (existingSlip) {
      throw new ConflictException(
        'A duty slip has already been generated for this booking',
      );
    }

    // 4. Fetch the active assignment for this booking to pre-populate driver and vehicle
    const assignment = await this.prisma.assignment.findFirst({
      where: {
        bookingId,
        status: 'ACTIVE',
      },
      include: { vehicle: true },
    });
    if (!assignment) {
      throw new BadRequestException(
        'No active resource assignment found for this booking.',
      );
    }

    // Auto-resolve matching rate card and category for this booking if not explicitly provided
    let resolvedRateCardId = dto.rateCardId;
    let resolvedExtraKmRate = dto.extraKmRate;
    let resolvedExtraHourRate = dto.extraHourRate;
    let resolvedBaseFare = dto.baseFare;
    const resolvedCarGroup = dto.carGroup || booking.vehicleTypeRequired || assignment.vehicle?.vehicleType;

    if (!resolvedRateCardId && booking.customerId && resolvedCarGroup) {
      const category = await this.prisma.vehicleCategory.findFirst({
        where: { name: { equals: resolvedCarGroup, mode: 'insensitive' } },
      });
      if (category) {
        const rc = await this.prisma.rateCard.findFirst({
          where: {
            vehicleCategoryId: category.id,
            OR: [
              { customerId: booking.customerId },
              { customerId: null },
            ],
            status: 'ACTIVE',
          },
          orderBy: [{ customerId: 'desc' }, { updatedAt: 'desc' }],
        });
        if (rc) {
          resolvedRateCardId = rc.id;
          if (resolvedExtraKmRate === undefined) resolvedExtraKmRate = Number(rc.extraKmRate);
          if (resolvedExtraHourRate === undefined) resolvedExtraHourRate = Number(rc.extraHourRate);
          if (resolvedBaseFare === undefined) resolvedBaseFare = Number(rc.fullDayRate || rc.halfDayRate);
        }
      }
    }

    // 5. Generate unique duty slip number with tenant configuration
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: booking.tenantId },
    });
    const dsPrefix =
      tenant?.dutySlipPrefix !== undefined
        ? tenant.dutySlipPrefix
        : 'DS-2026-';
    const dsStart = tenant?.dutySlipStartingNumber || 1001;
    const countSlips = await this.prisma.dutySlip.count({
      where: { tenantId: booking.tenantId },
    });
    let dutySlipNumber = '';
    let isUnique = false;
    let currentDsVal = countSlips + dsStart;
    while (!isUnique) {
      dutySlipNumber = `${dsPrefix}${currentDsVal}`;
      const existing = await this.prisma.dutySlip.findFirst({
        where: { tenantId: booking.tenantId, dutySlipNumber },
      });
      if (!existing) {
        isUnique = true;
      } else {
        currentDsVal++;
      }
    }

    // 6. Create the Duty Slip
    return this.prisma.dutySlip.create({
      data: {
        tenantId: booking.tenantId,
        dutySlipNumber,
        bookingId,
        driverId: assignment.driverId,
        vehicleId: assignment.vehicleId,
        reportingTime: new Date(dto.reportingTime),
        startKm: dto.startKm,
        status: DutySlipStatus.DRAFT,
        employeeId: employeeId || booking.employeeId,
        guestName: dto.guestName || booking.guestName,
        guestSalutation: dto.guestSalutation || booking.guestSalutation,
        carGroup: resolvedCarGroup,
        rateCardId: resolvedRateCardId,
        billingMode: dto.billingMode,
        baseFare: resolvedBaseFare,
        extraKmRate: resolvedExtraKmRate,
        extraHourRate: resolvedExtraHourRate,
        packageKm: dto.packageKm,
        packageHours: dto.packageHours,
        remarks: dto.remarks,
        pricingSnapshot: dto.pricingSnapshot || undefined,
      } as any,
      include: {
        booking: { include: { customer: true } },
        driver: true,
        vehicle: true,
      },
    });
  }

  async findAll(query: {
    page?: number;
    limit?: number;
    search?: string;
    status?: DutySlipStatus;
  }) {
    const page = Number(query.page) || 1;
    const limit = Number(query.limit) || 10;
    const skip = (page - 1) * limit;

    const where: any = {};

    if (query.status) {
      where.status = query.status;
    }

    if (query.search) {
      where.OR = [
        { dutySlipNumber: { contains: query.search, mode: 'insensitive' } },
        {
          booking: {
            bookingNumber: { contains: query.search, mode: 'insensitive' },
          },
        },
        {
          driver: {
            name: { contains: query.search, mode: 'insensitive' },
          },
        },
        {
          vehicle: {
            vehicleNumber: { contains: query.search, mode: 'insensitive' },
          },
        },
      ];
    }

    const [total, data] = await Promise.all([
      this.prisma.dutySlip.count({ where }),
      this.prisma.dutySlip.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          booking: { include: { customer: true } },
          driver: true,
          vehicle: true,
          trip: {
            select: {
              id: true,
              totalAmount: true,
              invoiceItems: {
                select: {
                  invoiceId: true,
                  invoice: {
                    select: {
                      id: true,
                      invoiceNumber: true,
                      status: true,
                    },
                  },
                },
              },
            },
          },
        },
      }),
    ]);

    const totalPages = Math.ceil(total / limit);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages,
      },
    };
  }

  async findOne(id: string) {
    const dutySlip = await this.prisma.dutySlip.findUnique({
      where: { id },
      include: {
        booking: { include: { customer: true } },
        driver: true,
        vehicle: true,
        trip: {
          include: {
            invoiceItems: {
              select: {
                invoiceId: true,
                invoice: {
                  select: {
                    id: true,
                    invoiceNumber: true,
                    status: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!dutySlip) {
      throw new NotFoundException('Duty slip not found');
    }

    return dutySlip;
  }

  async getVehicleLastKm(vehicleId: string) {
    const lastSlip = await this.prisma.dutySlip.findFirst({
      where: {
        vehicleId,
        endKm: { not: null },
      },
      orderBy: { createdAt: 'desc' },
      select: { endKm: true, startKm: true },
    });
    return {
      lastEndKm: lastSlip?.endKm ? Number(lastSlip.endKm) : 0,
    };
  }

  async update(id: string, dto: UpdateDutySlipDto) {
    const slip = await this.findOne(id);

    // If closing or filing the slip, validate KMs
    const startKm =
      dto.startKm !== undefined ? dto.startKm : Number(slip.startKm);
    const endKm =
      dto.endKm !== undefined
        ? dto.endKm
        : slip.endKm
          ? Number(slip.endKm)
          : undefined;

    if (endKm !== undefined && endKm < startKm) {
      throw new BadRequestException('End KM cannot be less than Start KM');
    }

    // Validate Start and End DateTimes
    const startDt = dto.startDateTime
      ? new Date(dto.startDateTime)
      : slip.startDateTime
        ? new Date(slip.startDateTime)
        : null;
    const endDt = dto.endDateTime
      ? new Date(dto.endDateTime)
      : slip.endDateTime
        ? new Date(slip.endDateTime)
        : null;

    if (startDt && endDt && endDt < startDt) {
      throw new BadRequestException(
        'End Date & Time cannot be before Start Date & Time',
      );
    }

    // Auto set status to FILLED if endKm is supplied and status is not explicitly set
    let targetStatus = dto.status ?? slip.status;
    if (dto.endKm !== undefined && targetStatus === DutySlipStatus.DRAFT) {
      targetStatus = DutySlipStatus.FILLED;
    }

    // Prevent silently downgrading a CLOSED duty slip (which has a Trip / Invoice) to FILLED or DRAFT
    if (
      slip.status === DutySlipStatus.CLOSED &&
      slip.trip &&
      targetStatus !== DutySlipStatus.CLOSED
    ) {
      this.logger.warn(
        `[InvoiceSync] Prevented status downgrade of CLOSED duty slip ${slip.dutySlipNumber} (${slip.id}) from CLOSED to ${targetStatus} because a linked Trip (${slip.trip.id}) exists. Keeping status CLOSED so invoice calculations stay consistent.`,
      );
      targetStatus = DutySlipStatus.CLOSED;
    }

    // Sanitize guest name and salutation
    const hasGuestUpdate = dto.guestName !== undefined || dto.guestSalutation !== undefined;
    const cleanGuestName = dto.guestName !== undefined
      ? (dto.guestName && dto.guestName.trim() ? dto.guestName.trim() : null)
      : undefined;
    const cleanGuestSalutation = hasGuestUpdate
      ? (cleanGuestName ? (dto.guestSalutation && dto.guestSalutation.trim() ? dto.guestSalutation.trim() : null) : null)
      : undefined;

    const changedFields: string[] = [];
    const syncCandidateKeys: Array<keyof UpdateDutySlipDto> = [
      'startKm',
      'endKm',
      'startDateTime',
      'endDateTime',
      'toll',
      'parking',
      'nightCharges',
      'driverAllowance',
      'extraCharges',
      'stateTax',
      'mcd',
      'baseFare',
    ];
    for (const key of syncCandidateKeys) {
      if (dto[key] !== undefined) changedFields.push(key);
    }
    const explicitPricingSnapshot = dto.pricingSnapshot !== undefined;

    return this.prisma.$transaction(async (tx) => {
      // Update guest/route fields on Booking if any are provided
      if (
        hasGuestUpdate ||
        dto.bookingBy !== undefined ||
        dto.remarks !== undefined ||
        dto.pickupLocation !== undefined ||
        dto.dropLocation !== undefined ||
        dto.tripType !== undefined
      ) {
        await tx.booking.update({
          where: { id: slip.bookingId },
          data: {
            guestName: cleanGuestName,
            guestSalutation: cleanGuestSalutation,
            bookingBy: dto.bookingBy,
            pickupLocation: dto.pickupLocation !== undefined ? dto.pickupLocation : undefined,
            dropLocation: dto.dropLocation !== undefined ? dto.dropLocation : undefined,
            tripType: dto.tripType !== undefined ? (dto.tripType as any) : undefined,
            remarks: dto.remarks,
          },
        });
      }

      await tx.dutySlip.update({
        where: { id },
        data: {
          reportingTime: dto.reportingTime
            ? new Date(dto.reportingTime)
            : undefined,
          startKm: dto.startKm,
          endKm: dto.endKm,
          toll: dto.toll,
          parking: dto.parking,
          nightCharges: dto.nightCharges,
          driverAllowance: dto.driverAllowance,
          extraCharges: dto.extraCharges,
          startDateTime: dto.startDateTime
            ? new Date(dto.startDateTime)
            : undefined,
          endDateTime: dto.endDateTime ? new Date(dto.endDateTime) : undefined,
          stateTax: dto.stateTax,
          mcd: dto.mcd,
          status: targetStatus,
          employeeId: dto.employeeId,
          driverId: dto.driverId,
          vehicleId: dto.vehicleId,
          guestName: cleanGuestName,
          guestSalutation: cleanGuestSalutation,
          carGroup: dto.carGroup !== undefined ? dto.carGroup : undefined,
          rateCardId: dto.rateCardId !== undefined ? dto.rateCardId : undefined,
          billingMode: dto.billingMode !== undefined ? dto.billingMode : undefined,
          baseFare: dto.baseFare !== undefined ? dto.baseFare : undefined,
          extraKmRate: dto.extraKmRate !== undefined ? dto.extraKmRate : undefined,
          extraHourRate: dto.extraHourRate !== undefined ? dto.extraHourRate : undefined,
          packageKm: dto.packageKm !== undefined ? dto.packageKm : undefined,
          packageHours: dto.packageHours !== undefined ? dto.packageHours : undefined,
          remarks: dto.remarks !== undefined ? dto.remarks : undefined,
          pricingSnapshot: dto.pricingSnapshot !== undefined ? dto.pricingSnapshot : undefined,
        },
      });

      // Immediately propagate edits on a duty slip that has a Trip into Trip, InvoiceItem, and Invoice
      if (slip.trip && (changedFields.length > 0 || explicitPricingSnapshot)) {
        await syncTripFromDutySlipInTx(tx, id, {
          force: true,
          changedFields,
          explicitPricingSnapshot,
          logger: this.logger,
          reasonPrefix: `DutySlip ${slip.dutySlipNumber} updated via PATCH /duty-slips/${id}`,
        });
      }

      return tx.dutySlip.findUnique({
        where: { id },
        include: {
          booking: { include: { customer: true } },
          driver: true,
          vehicle: true,
          trip: {
            include: {
              invoiceItems: {
                select: {
                  invoiceId: true,
                  amount: true,
                  invoice: {
                    select: {
                      id: true,
                      invoiceNumber: true,
                      status: true,
                    },
                  },
                },
              },
            },
          },
        },
      });
    });
  }

  async reopenBilling(id: string) {
    const slip = await this.prisma.dutySlip.findUnique({
      where: { id },
      include: { trip: true },
    });
    if (!slip) {
      throw new NotFoundException('Duty slip not found');
    }

    const baseSnapshot =
      slip.pricingSnapshot &&
      typeof slip.pricingSnapshot === 'object' &&
      !Array.isArray(slip.pricingSnapshot)
        ? { ...(slip.pricingSnapshot as Record<string, unknown>) }
        : {};

    return this.prisma.dutySlip.update({
      where: { id },
      data: {
        pricingSnapshot: {
          ...baseSnapshot,
          billingState: slip.trip ? 'OPEN_FOR_REBILL' : 'OPEN_FOR_REBOOKING',
          billedWithoutActiveInvoice: false,
          reopenedAt: new Date().toISOString(),
        } as any,
      },
      include: {
        booking: { include: { customer: true } },
        driver: true,
        vehicle: true,
        trip: {
          select: {
            id: true,
            totalAmount: true,
            invoiceItems: {
              select: {
                invoiceId: true,
                invoice: {
                  select: {
                    id: true,
                    invoiceNumber: true,
                    status: true,
                  },
                },
              },
            },
          },
        },
      },
    });
  }

  async remove(id: string) {
    const slip = await this.prisma.dutySlip.findUnique({
      where: { id },
      include: {
        trip: {
          include: {
            invoiceItems: true,
          },
        },
        booking: true,
      },
    });

    if (!slip) {
      throw new NotFoundException('Duty slip not found');
    }

    if (
      slip.trip &&
      slip.trip.invoiceItems &&
      slip.trip.invoiceItems.length > 0
    ) {
      throw new BadRequestException(
        'Cannot delete a duty slip that has already been billed on an invoice. Please remove it from the invoice first.',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      // 1. Delete associated Trip if unbilled
      if (slip.trip) {
        await tx.trip.delete({
          where: { id: slip.trip.id },
        });
      }

      // 2. Delete associated Assignment(s) for this booking, if any
      if (slip.bookingId) {
        await tx.assignment.deleteMany({
          where: { bookingId: slip.bookingId },
        });
      }

      // 3. Delete Duty Slip itself
      const deletedSlip = await tx.dutySlip.delete({
        where: { id },
      });

      // 4. Reset Booking status to PENDING
      if (slip.bookingId) {
        await tx.booking.update({
          where: { id: slip.bookingId },
          data: { status: BookingStatus.PENDING },
        });
      }

      // 5. Check if driver has other active assignments; if not, revert status to AVAILABLE
      if (slip.driverId) {
        const activeDriverAssignments = await tx.assignment.count({
          where: {
            driverId: slip.driverId,
            status: AssignmentStatus.ACTIVE,
          },
        });
        if (activeDriverAssignments === 0) {
          await tx.driver.update({
            where: { id: slip.driverId },
            data: { status: DriverStatus.AVAILABLE },
          });
        }
      }

      // 6. Check if vehicle has other active assignments; if not, revert status to AVAILABLE
      if (slip.vehicleId) {
        const activeVehicleAssignments = await tx.assignment.count({
          where: {
            vehicleId: slip.vehicleId,
            status: AssignmentStatus.ACTIVE,
          },
        });
        if (activeVehicleAssignments === 0) {
          await tx.vehicle.update({
            where: { id: slip.vehicleId },
            data: { status: VehicleStatus.AVAILABLE },
          });
        }
      }

      return deletedSlip;
    });
  }

  async generatePdf(id: string): Promise<Buffer> {
    const slip = await this.findOne(id);
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: slip.tenantId },
    });

    const companyName = tenant?.name || 'TRAVEL DREAM';
    const slipTitle = tenant?.dutySlipTitle || 'TRIP OPERATIONAL DUTY SLIP';

    const primaryColor = tenant?.pdfColorPrimary || '#1E3A8A';
    const isRefined = tenant?.pdfTheme === 'REFINED';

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

    const logoBuffer = await (async () => {
      const logoUrl = tenant?.logoUrl || '/logo.png';
      if (logoUrl.startsWith('http://') || logoUrl.startsWith('https://')) {
        try {
          const res = await fetch(logoUrl, {
            signal: AbortSignal.timeout(2000),
          });
          if (res.ok) {
            return Buffer.from(await res.arrayBuffer());
          }
        } catch (e: any) {
          console.warn('Failed to fetch logo from URL:', logoUrl, e.message);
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
    })();

    const signatureBuffer = await (async () => {
      const sigUrl = tenant?.digitalSignatureUrl;
      if (!sigUrl) return null;

      // Handle Data URL (base64)
      if (sigUrl.startsWith('data:image/')) {
        try {
          const base64Data = sigUrl.split(',')[1];
          if (base64Data) {
            return Buffer.from(base64Data, 'base64');
          }
        } catch (e: any) {
          console.warn('Failed to parse base64 digital signature:', e.message);
        }
      }

      // Handle HTTP/HTTPS URL
      if (sigUrl.startsWith('http://') || sigUrl.startsWith('https://')) {
        try {
          const res = await fetch(sigUrl, {
            signal: AbortSignal.timeout(2500),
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

      // Handle local file paths
      try {
        const fs = require('fs');
        const cleanPath = sigUrl.replace(/^\//, '');
        const pathsToTry = [
          path.resolve(__dirname, '..', 'assets', cleanPath),
          path.resolve(__dirname, '..', '..', 'frontend', 'public', cleanPath),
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
    })();

    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({ margin: 50, size: 'A4' });
      const chunks: Buffer[] = [];

      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', (err) => reject(err));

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

      const titleStr = normalizeText(slipTitle).toUpperCase();
      const companyNameUpper = normalizeText(companyName).toUpperCase();
      const hasLogo = logoBuffer && !tenant?.hideLogoOnPdf;

      // Draw Logo on Top-Left (Bigger: 130x65)
      if (hasLogo) {
        try {
          doc.image(logoBuffer, 50, 10, {
            width: 130,
            height: 65,
            fit: [130, 65],
          });
        } catch (e) {
          console.warn('Failed to draw logo on duty slip:', e);
        }
      }

      const textStartX = hasLogo ? 190 : 50;
      const textWidth = hasLogo ? 355 : 495;
      const companyNameColor = tenant?.pdfColorCompanyName || primaryColor;

      // Company Name (scaled/wrapped dynamically so it never overlaps title)
      const nameFontSize = fitFontSize(
        companyNameUpper,
        fontBold,
        textWidth,
        22,
        12,
      );
      doc.fillColor(companyNameColor).fontSize(nameFontSize).font(fontBold);
      const nameHeight = doc.heightOfString(companyNameUpper, {
        width: textWidth,
      });
      doc.text(companyNameUpper, textStartX, 15, {
        width: textWidth,
        align: 'left',
      });

      // Duty Slip Title (positioned dynamically below company name)
      const titleY = Math.max(40, 15 + nameHeight + 3);
      const titleFontSize = fitFontSize(titleStr, fontBold, textWidth, 11.5, 8);
      doc.fillColor('#334155').fontSize(titleFontSize).font(fontBold);
      const titleHeight = doc.heightOfString(titleStr, { width: textWidth });
      doc.text(titleStr, textStartX, titleY, {
        width: textWidth,
        align: 'left',
      });

      // Address & Helpline info
      let currentHeaderY = Math.max(55, titleY + titleHeight + 3);

      const addressStr = normalizeText(tenant?.companyAddress);
      if (addressStr) {
        doc.fontSize(8.5).font(fontRegular);
        const addrHeight = doc.heightOfString(addressStr, { width: textWidth });
        doc.fillColor('#475569').text(addressStr, textStartX, currentHeaderY, {
          width: textWidth,
          align: 'left',
        });
        currentHeaderY += addrHeight + 3;
      }

      const phoneClean = normalizeText(tenant?.companyPhone).replace(
        /\n/g,
        ', ',
      );
      const emailClean = normalizeText(tenant?.companyEmail);
      const helplineStr = phoneClean
        ? `Helpline / Contact: ${phoneClean}${emailClean ? ` | Email: ${emailClean}` : ''}`
        : emailClean
          ? `Email: ${emailClean}`
          : '';

      if (helplineStr) {
        doc.fontSize(8.5).font(fontBold);
        const helplineHeight = doc.heightOfString(helplineStr, {
          width: textWidth,
        });
        doc
          .fillColor(primaryColor)
          .text(helplineStr, textStartX, currentHeaderY, {
            width: textWidth,
            align: 'left',
          });
        currentHeaderY += helplineHeight + 3;
      }

      // Draw horizontal divider line
      const lineY = Math.max(currentHeaderY + 4, 82);
      if (isRefined) {
        doc
          .moveTo(50, lineY)
          .lineTo(545, lineY)
          .lineWidth(1)
          .stroke(primaryColor);
        doc
          .moveTo(50, lineY + 2.5)
          .lineTo(545, lineY + 2.5)
          .lineWidth(0.5)
          .stroke(primaryColor);
        doc.lineWidth(1); // reset line width
      } else {
        doc
          .moveTo(50, lineY)
          .lineTo(545, lineY)
          .lineWidth(0.5)
          .stroke('#CBD5E1');
      }

      // Reset text settings
      doc.fillColor('#0F172A').fontSize(10);

      const tableStartY = lineY + 8;

      // Section 1: Slip and Booking Info Metadata Table (With bounded text widths)
      doc.rect(50, tableStartY, 495, 52).stroke('#E2E8F0');
      doc
        .moveTo(50, tableStartY + 26)
        .lineTo(545, tableStartY + 26)
        .stroke('#E2E8F0');
      if (!isRefined) {
        doc
          .moveTo(297, tableStartY)
          .lineTo(297, tableStartY + 26)
          .stroke('#E2E8F0');
      }

      // Row 1 Columns
      const dsNoVal = normalizeText(slip.dutySlipNumber);
      const dsNoFont = fitFontSize(dsNoVal, fontRegular, 139, 10, 7);
      doc.font(fontBold).fontSize(10).text('Duty Slip No:', 60, tableStartY + 8, {
        width: 86,
        lineBreak: false,
      });
      doc
        .font(fontRegular)
        .fontSize(dsNoFont)
        .text(dsNoVal, 150, tableStartY + 8, { width: 139, lineBreak: false });

      const bookingCode = normalizeText(
        slip.booking?.bookingNumber || 'DIRECT-DS',
      );
      const bookingCodeFont = fitFontSize(bookingCode, fontRegular, 137, 10, 7);
      doc.font(fontBold).fontSize(10).text('Booking Code:', 307, tableStartY + 8, {
        width: 89,
        lineBreak: false,
      });
      doc
        .font(fontRegular)
        .fontSize(bookingCodeFont)
        .text(bookingCode, 400, tableStartY + 8, {
          width: 137,
          lineBreak: false,
        });

      // Row 2 Column: Trip Date & Time and Status
      doc
        .font(fontBold)
        .fontSize(10)
        .text('Trip Date & Time:', 60, tableStartY + 33, {
          width: 115,
          lineBreak: false,
        });
      const tripDateVal =
        slip.startDateTime || slip.reportingTime || slip.booking?.pickupDate;
      const repDate = new Date(tripDateVal).toLocaleDateString('en-GB');
      const repTime = new Date(tripDateVal).toLocaleTimeString('en-GB', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
      const dateTimeStr = `${repDate} ${repTime}`;
      const dateTimeFont = fitFontSize(dateTimeStr, fontRegular, 110, 10, 7);
      doc
        .font(fontRegular)
        .fontSize(dateTimeFont)
        .text(dateTimeStr, 180, tableStartY + 33, {
          width: 110,
          lineBreak: false,
        });

      doc.font(fontBold).fontSize(10).text('Status:', 307, tableStartY + 33, {
        width: 89,
        lineBreak: false,
      });
      const statusColor =
        slip.status === 'CLOSED'
          ? '#16A34A'
          : slip.status === 'FILLED'
            ? '#2563EB'
            : '#D97706';
      const statusText = normalizeText(slip.status);
      doc
        .font(fontBold)
        .fontSize(fitFontSize(statusText, fontBold, 137, 10, 7))
        .fillColor(statusColor)
        .text(statusText, 400, tableStartY + 33, {
          width: 137,
          lineBreak: false,
        });
      doc.fillColor('#0F172A').fontSize(10);

      // Section 2: Customer & Route Information Card (Dynamic wrapping, no truncation/overflow)
      const sec2TitleY = tableStartY + 60;
      const sec2BoxY = sec2TitleY + 15;
      doc
        .fontSize(12)
        .font(fontBold)
        .text('Customer & Route Details', 50, sec2TitleY);

      const custName = normalizeText(
        slip.booking?.customer?.name
          ? slip.booking.customer.name +
              (slip.booking.customer.companyName &&
              slip.booking.customer.companyName !== slip.booking.customer.name
                ? ` (${slip.booking.customer.companyName})`
                : '')
          : (slip as any).manualCustomerName || 'Direct Customer',
      );

      const rawGuest = normalizeText(
        slip.guestName ||
          slip.booking?.guestName ||
          (slip as any).manualGuestName ||
          '',
      ).trim();
      const guestSal = normalizeText(
        slip.guestSalutation || slip.booking?.guestSalutation || '',
      ).trim();
      const guestDisplay = rawGuest
        ? guestSal
          ? `${guestSal} ${rawGuest}`
          : rawGuest
        : '---';

      const dutyTypeVal = normalizeText(
        (slip.booking?.tripType || 'LOCAL').replace(/_/g, ' '),
      );
      const empId = normalizeText(
        slip.employeeId || slip.booking?.employeeId || '---',
      );
      const bookedBy = normalizeText(
        slip.booking?.bookingBy || 'Direct Walk-in',
      );
      const pickupLoc = normalizeText(
        slip.booking?.pickupLocation ||
          (slip as any).manualPickupLocation ||
          '---',
      );
      const dropLoc = normalizeText(
        slip.booking?.dropLocation || (slip as any).manualDropLocation || '---',
      );

      doc.font(fontRegular).fontSize(9.5);
      const sec2Row1H = Math.max(
        14,
        doc.heightOfString(custName, { width: 150 }),
        doc.heightOfString(guestDisplay, { width: 160 }),
      );
      const sec2Row2RelY = 8 + sec2Row1H + 5;
      const sec2Row2H = Math.max(
        14,
        doc.heightOfString(dutyTypeVal, { width: 100 }),
        doc.heightOfString(empId, { width: 58 }),
        doc.heightOfString(bookedBy, { width: 100 }),
      );
      const sec2Row3RelY = sec2Row2RelY + sec2Row2H + 6;
      const sec2Row3H = Math.max(
        14,
        doc.heightOfString(pickupLoc, { width: 385 }),
      );
      const sec2Row4RelY = sec2Row3RelY + sec2Row3H + 6;
      const sec2Row4H = Math.max(
        14,
        doc.heightOfString(dropLoc, { width: 385 }),
      );
      const sec2BoxH = Math.max(95, sec2Row4RelY + sec2Row4H + 10);

      doc.rect(50, sec2BoxY, 495, sec2BoxH).stroke('#E2E8F0');

      doc
        .fontSize(9.5)
        .font(fontBold)
        .text('Customer Name:', 60, sec2BoxY + 8, {
          width: 86,
          lineBreak: false,
        });
      doc.font(fontRegular).text(custName, 150, sec2BoxY + 8, { width: 150 });

      doc.font(fontBold).text('Guest Name:', 307, sec2BoxY + 8, {
        width: 65,
        lineBreak: false,
      });
      doc.font(fontRegular).text(guestDisplay, 375, sec2BoxY + 8, {
        width: 160,
      });

      doc.font(fontBold).text('Duty Type:', 60, sec2BoxY + sec2Row2RelY, {
        width: 86,
        lineBreak: false,
      });
      doc
        .font(fontRegular)
        .text(dutyTypeVal, 150, sec2BoxY + sec2Row2RelY, { width: 100 });

      doc.font(fontBold).text('Emp ID:', 260, sec2BoxY + sec2Row2RelY, {
        width: 42,
        lineBreak: false,
      });
      doc
        .font(fontRegular)
        .text(empId, 305, sec2BoxY + sec2Row2RelY, { width: 58 });

      doc.font(fontBold).text('Booked By:', 370, sec2BoxY + sec2Row2RelY, {
        width: 60,
        lineBreak: false,
      });
      doc
        .font(fontRegular)
        .text(bookedBy, 435, sec2BoxY + sec2Row2RelY, { width: 100 });

      doc.font(fontBold).text('Pickup Address:', 60, sec2BoxY + sec2Row3RelY, {
        width: 86,
        lineBreak: false,
      });
      doc
        .font(fontRegular)
        .text(pickupLoc, 150, sec2BoxY + sec2Row3RelY, { width: 385 });

      doc.font(fontBold).text('Drop Address:', 60, sec2BoxY + sec2Row4RelY, {
        width: 86,
        lineBreak: false,
      });
      doc
        .font(fontRegular)
        .text(dropLoc, 150, sec2BoxY + sec2Row4RelY, { width: 385 });

      // Section 3: Driver & Vehicle Allocation Details (Dynamic wrapping)
      const sec3TitleY = sec2BoxY + sec2BoxH + 12;
      const sec3BoxY = sec3TitleY + 15;
      doc
        .fontSize(12)
        .font(fontBold)
        .text('Allocated Resources', 50, sec3TitleY);

      const driverNameStr = normalizeText(slip.driver?.name || '');
      const vehicleNoStr = normalizeText(slip.vehicle?.vehicleNumber || '');
      const carTypeStr = normalizeText(
        `${slip.vehicle?.model || ''} (${slip.vehicle?.vehicleType || ''})`,
      );

      doc.font(fontRegular).fontSize(9.5);
      const driverH = doc.heightOfString(driverNameStr, { width: 140 });
      const vehNoH = doc.heightOfString(vehicleNoStr, { width: 120 });
      const carTypeH = doc.heightOfString(carTypeStr, { width: 155 });
      const sec3BoxH = Math.max(
        40,
        12 + driverH + 10,
        7 + vehNoH + 4 + carTypeH + 8,
      );

      doc.rect(50, sec3BoxY, 495, sec3BoxH).stroke('#E2E8F0');
      if (!isRefined) {
        doc
          .moveTo(297, sec3BoxY)
          .lineTo(297, sec3BoxY + sec3BoxH)
          .stroke('#E2E8F0');
      }

      // Left Column (Driver)
      doc
        .fontSize(9.5)
        .font(fontBold)
        .text('Driver Name:', 60, sec3BoxY + 12, {
          width: 86,
          lineBreak: false,
        });
      doc
        .font(fontRegular)
        .text(driverNameStr, 150, sec3BoxY + 12, { width: 140 });

      // Right Column (Vehicle Number & Car Type)
      doc.font(fontBold).text('VEHICLE NUMBER:', 307, sec3BoxY + 7, {
        width: 104,
        lineBreak: false,
      });
      doc
        .font(fontRegular)
        .text(vehicleNoStr, 415, sec3BoxY + 7, { width: 120 });
      const carTypeRelY = Math.max(22, 7 + vehNoH + 4);
      doc.font(fontBold).text('CAR TYPE:', 307, sec3BoxY + carTypeRelY, {
        width: 68,
        lineBreak: false,
      });
      doc
        .font(fontRegular)
        .text(carTypeStr, 380, sec3BoxY + carTypeRelY, { width: 155 });

      // Section 4: Trip Details (Dynamic wrapping for remarks)
      const sec4TitleY = sec3BoxY + sec3BoxH + 10;
      const sec4BoxY = sec4TitleY + 15;
      doc.fontSize(12).font(fontBold).text('Trip Details', 50, sec4TitleY);

      const reqVehicleStr = normalizeText(
        slip.booking?.vehicleTypeRequired || slip.vehicle?.vehicleType || '',
      );

      let driverRemarksVal = normalizeText(
        (slip as any).remarks || slip.booking?.remarks || '',
      ).trim();
      if (driverRemarksVal.startsWith('{')) {
        try {
          const parsed = JSON.parse(driverRemarksVal);
          driverRemarksVal = normalizeText(parsed.userNotes || '').trim();
        } catch (e) {}
      }
      const notesShortStr = driverRemarksVal
        ? driverRemarksVal.replace(/\n+/g, ' ').slice(0, 60)
        : '____________________';
      const remarksDisplayStr = driverRemarksVal
        ? driverRemarksVal
        : '______________________________________________________';

      doc.font(fontRegular).fontSize(9.5);
      const reqVehH = doc.heightOfString(reqVehicleStr, { width: 140 });
      const notesShortH = doc.heightOfString(notesShortStr, { width: 155 });
      const sec4Row2RelY = Math.max(27, 9 + Math.max(reqVehH, notesShortH) + 5);
      const remarksH = driverRemarksVal
        ? doc.heightOfString(remarksDisplayStr, { width: 385 })
        : 12;
      const sec4BoxH = Math.max(45, sec4Row2RelY + remarksH + 8);

      doc.rect(50, sec4BoxY, 495, sec4BoxH).stroke('#E2E8F0');
      if (!isRefined) {
        doc
          .moveTo(297, sec4BoxY)
          .lineTo(297, sec4BoxY + sec4Row2RelY - 3)
          .stroke('#E2E8F0');
      }

      doc
        .fontSize(9.5)
        .font(fontBold)
        .text('Req. Vehicle:', 60, sec4BoxY + 9, {
          width: 86,
          lineBreak: false,
        });
      doc
        .font(fontRegular)
        .text(reqVehicleStr, 150, sec4BoxY + 9, { width: 140 });

      doc.font(fontBold).text('Driver Notes:', 307, sec4BoxY + 9, {
        width: 68,
        lineBreak: false,
      });
      doc
        .font(fontRegular)
        .text(notesShortStr, 380, sec4BoxY + 9, {
          width: 155,
          height: 14,
          lineBreak: false,
          ellipsis: true,
        });

      doc.font(fontBold).text('Driver Remarks:', 60, sec4BoxY + sec4Row2RelY, {
        width: 86,
        lineBreak: false,
      });
      if (driverRemarksVal) {
        doc
          .font(fontRegular)
          .text(remarksDisplayStr, 150, sec4BoxY + sec4Row2RelY, {
            width: 385,
          });
      } else {
        doc
          .moveTo(150, sec4BoxY + sec4Row2RelY + 10)
          .lineTo(535, sec4BoxY + sec4Row2RelY + 10)
          .lineWidth(0.5)
          .stroke('#94A3B8');
        doc.lineWidth(1);
      }

      // Section 5: Operational Trip Logs
      const sec5TitleY = sec4BoxY + sec4BoxH + 10;
      const sec5BoxY = sec5TitleY + 15;
      doc
        .fontSize(12)
        .font(fontBold)
        .text('Operational Trip Logs', 50, sec5TitleY);

      doc.rect(50, sec5BoxY, 495, 70).stroke('#E2E8F0');
      doc
        .moveTo(50, sec5BoxY + 30)
        .lineTo(545, sec5BoxY + 30)
        .stroke('#E2E8F0');
      if (!isRefined) {
        doc
          .moveTo(165, sec5BoxY)
          .lineTo(165, sec5BoxY + 70)
          .stroke('#E2E8F0');
        doc
          .moveTo(280, sec5BoxY)
          .lineTo(280, sec5BoxY + 70)
          .stroke('#E2E8F0');
        doc
          .moveTo(395, sec5BoxY)
          .lineTo(395, sec5BoxY + 70)
          .stroke('#E2E8F0');
      }

      // Table Header Row
      doc.fontSize(8).font(fontBold);
      doc.text('START KM', 55, sec5BoxY + 10, { width: 105, lineBreak: false });
      doc.text('END KM', 170, sec5BoxY + 10, { width: 105, lineBreak: false });
      doc.text('START DATE & TIME', 285, sec5BoxY + 10, {
        width: 105,
        lineBreak: false,
      });
      doc.text('END DATE & TIME', 400, sec5BoxY + 10, {
        width: 140,
        lineBreak: false,
      });

      // Resolve Start/End Values
      const hasStartKm = slip.startKm !== null && slip.startKm !== undefined;
      const startKmVal = hasStartKm
        ? Number(slip.startKm)
        : slip.trip?.startKm
          ? Number(slip.trip.startKm)
          : null;
      const startKmDisplay =
        startKmVal !== null ? `${startKmVal.toFixed(2)} KM` : '___________ KM';

      const endKmRaw = slip.endKm || slip.trip?.endKm;
      const hasEndKm =
        endKmRaw !== null && endKmRaw !== undefined && Number(endKmRaw) > 0;
      const endKmDisplay = hasEndKm
        ? `${Number(endKmRaw).toFixed(2)} KM`
        : '___________ KM';

      const sDateVal =
        slip.startDateTime || slip.reportingTime || slip.trip?.startDateTime;
      const sDateDisplay = sDateVal
        ? `${new Date(sDateVal).toLocaleDateString('en-GB')} ${new Date(sDateVal).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })}`
        : '___/___/___  ___:___';

      const eDateVal = slip.endDateTime || slip.trip?.endDateTime;
      const eDateDisplay = eDateVal
        ? `${new Date(eDateVal).toLocaleDateString('en-GB')} ${new Date(eDateVal).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })}`
        : '___/___/___  ___:___';

      // Table Data Row (scaled cleanly to column width)
      doc
        .font(fontBold)
        .fontSize(fitFontSize(startKmDisplay, fontBold, 105, 8.5, 6))
        .text(startKmDisplay, 55, sec5BoxY + 45, {
          width: 105,
          lineBreak: false,
        });
      doc
        .fontSize(fitFontSize(endKmDisplay, fontBold, 105, 8.5, 6))
        .text(endKmDisplay, 170, sec5BoxY + 45, {
          width: 105,
          lineBreak: false,
        });
      doc
        .fontSize(fitFontSize(sDateDisplay, fontBold, 105, 8.5, 6))
        .text(sDateDisplay, 285, sec5BoxY + 45, {
          width: 105,
          lineBreak: false,
        });
      doc
        .fontSize(fitFontSize(eDateDisplay, fontBold, 140, 8.5, 6))
        .text(eDateDisplay, 400, sec5BoxY + 45, {
          width: 140,
          lineBreak: false,
        });

      // Section 6: Tolls & Charges Receipt Table
      let sec6TitleY = sec5BoxY + 80;
      if (sec6TitleY + 135 > 790) {
        doc.addPage();
        sec6TitleY = 50;
      }
      const sec6BoxY = sec6TitleY + 15;
      doc
        .fontSize(12)
        .font(fontBold)
        .text('Tolls & Incidentals Breakdown', 50, sec6TitleY);

      doc.rect(50, sec6BoxY, 495, 120).stroke('#E2E8F0');
      doc
        .moveTo(50, sec6BoxY + 30)
        .lineTo(545, sec6BoxY + 30)
        .stroke('#E2E8F0');
      doc
        .moveTo(50, sec6BoxY + 60)
        .lineTo(545, sec6BoxY + 60)
        .stroke('#E2E8F0');
      doc
        .moveTo(50, sec6BoxY + 90)
        .lineTo(545, sec6BoxY + 90)
        .stroke('#E2E8F0');
      if (!isRefined) {
        doc
          .moveTo(297, sec6BoxY)
          .lineTo(297, sec6BoxY + 120)
          .stroke('#E2E8F0');
      }

      const isClosedOrFilled =
        slip.status !== 'DRAFT' || hasEndKm || !!slip.trip;

      const drawChargeCell = (
        label: string,
        labelX: number,
        valX: number,
        valW: number,
        y: number,
        valueText: string,
        isTotal = false,
      ) => {
        doc
          .fontSize(9.5)
          .font(fontBold)
          .fillColor('#0F172A')
          .text(label, labelX, y, {
            width: valX - labelX - 4,
            lineBreak: false,
          });
        const vFontName = isTotal ? fontBold : fontRegular;
        const vFontSize = fitFontSize(valueText, vFontName, valW, 9.5, 6.5);
        doc
          .font(vFontName)
          .fontSize(vFontSize)
          .fillColor(isTotal ? primaryColor : '#0F172A')
          .text(valueText, valX, y, { width: valW, lineBreak: false });
      };

      drawChargeCell(
        'Toll Charges:',
        60,
        180,
        109,
        sec6BoxY + 10,
        !isClosedOrFilled
          ? 'INR ___________'
          : `INR ${Number(slip.toll || 0).toFixed(2)}`,
      );
      drawChargeCell(
        'Parking Charges:',
        307,
        420,
        117,
        sec6BoxY + 10,
        !isClosedOrFilled
          ? 'INR ___________'
          : `INR ${Number(slip.parking || 0).toFixed(2)}`,
      );
      drawChargeCell(
        'State Tax:',
        60,
        180,
        109,
        sec6BoxY + 40,
        !isClosedOrFilled
          ? 'INR ___________'
          : `INR ${Number(slip.stateTax || 0).toFixed(2)}`,
      );
      drawChargeCell(
        'MCD Toll:',
        307,
        420,
        117,
        sec6BoxY + 40,
        !isClosedOrFilled
          ? 'INR ___________'
          : `INR ${Number(slip.mcd || 0).toFixed(2)}`,
      );
      drawChargeCell(
        'Night Allowance:',
        60,
        180,
        109,
        sec6BoxY + 70,
        !isClosedOrFilled
          ? 'INR ___________'
          : `INR ${Number(slip.nightCharges || 0).toFixed(2)}`,
      );
      drawChargeCell(
        'Driver Allowance:',
        307,
        420,
        117,
        sec6BoxY + 70,
        !isClosedOrFilled
          ? 'INR ___________'
          : `INR ${Number(slip.driverAllowance || 0).toFixed(2)}`,
      );

      let extraChargesVal = Number(slip.extraCharges || 0);
      try {
        const remarksStr = (
          (slip as any).remarks ||
          slip.booking?.remarks ||
          ''
        ).trim();
        if (remarksStr.startsWith('{')) {
          const parsed = JSON.parse(remarksStr);
          if (parsed.isFlexible) {
            const customSum = Array.isArray(parsed.items)
              ? parsed.items.reduce(
                  (s: number, i: any) => s + (Number(i.amount) || 0),
                  0,
                )
              : 0;
            if (typeof parsed.miscCharges !== 'undefined') {
              extraChargesVal = Number(parsed.miscCharges || 0);
            } else if (Math.abs(extraChargesVal - customSum) < 0.01) {
              extraChargesVal = 0;
            }
          }
        }
      } catch (e) {}

      drawChargeCell(
        'Extra / Misc Charges:',
        60,
        180,
        109,
        sec6BoxY + 100,
        !isClosedOrFilled
          ? 'INR ___________'
          : `INR ${extraChargesVal.toFixed(2)}`,
      );

      const totalTolls =
        Number(slip.toll || 0) +
        Number(slip.parking || 0) +
        Number(slip.stateTax || 0) +
        Number(slip.mcd || 0) +
        Number(slip.nightCharges || 0) +
        Number(slip.driverAllowance || 0) +
        extraChargesVal;
      drawChargeCell(
        'Total Incidentals:',
        307,
        420,
        117,
        sec6BoxY + 100,
        !isClosedOrFilled ? 'INR ___________' : `INR ${totalTolls.toFixed(2)}`,
        true,
      );

      // Reset color
      doc.fillColor('#0F172A');

      // Footer Signatures (guaranteed never to overlap Section 6 or clip bottom)
      let sigLineY = sec6BoxY + 165;
      if (sigLineY + 30 > 790) {
        if (sec6BoxY + 150 <= 765) {
          sigLineY = 760;
        } else {
          doc.addPage();
          sigLineY = 120;
        }
      }
      doc.fontSize(8).font(fontBold);
      doc.text('DRIVER SIGNATURE', 60, sigLineY + 15, {
        width: 140,
        lineBreak: false,
      });
      doc.text('CUSTOMER SIGNATURE', 225, sigLineY + 15, {
        width: 140,
        lineBreak: false,
      });
      doc.text('DISPATCH AUTHORIZED', 390, sigLineY + 15, {
        width: 140,
        lineBreak: false,
      });

      doc.font(fontRegular);
      doc.text('-------------------------', 60, sigLineY, {
        width: 140,
        lineBreak: false,
      });
      doc.text('-------------------------', 225, sigLineY, {
        width: 140,
        lineBreak: false,
      });

      if (signatureBuffer) {
        try {
          doc.image(signatureBuffer, 385, sigLineY - 30, {
            width: 110,
            height: 28,
            fit: [110, 28],
          });
        } catch (e) {
          doc.text('-------------------------', 390, sigLineY, {
            width: 140,
            lineBreak: false,
          });
        }
      } else {
        doc.text('-------------------------', 390, sigLineY, {
          width: 140,
          lineBreak: false,
        });
      }

      // End PDF stream
      doc.end();
    });
  }
}
