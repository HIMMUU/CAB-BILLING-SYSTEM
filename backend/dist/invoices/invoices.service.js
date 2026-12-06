"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.InvoicesService = void 0;
const common_1 = require("@nestjs/common");
const path = __importStar(require("path"));
const prisma_service_1 = require("../prisma/prisma.service");
const client_1 = require("@prisma/client");
const trips_service_1 = require("../trips/trips.service");
const pdfkit_1 = __importDefault(require("pdfkit"));
let InvoicesService = class InvoicesService {
    constructor(prisma, tripsService) {
        this.prisma = prisma;
        this.tripsService = tripsService;
    }
    async create(dto) {
        const tripIds = dto.tripIds && dto.tripIds.length > 0
            ? dto.tripIds
            : dto.tripId
                ? [dto.tripId]
                : [];
        if (tripIds.length === 0) {
            throw new common_1.BadRequestException('At least one Trip ID is required');
        }
        const existingItems = await this.prisma.invoiceItem.findMany({
            where: { tripId: { in: tripIds } },
        });
        if (existingItems.length > 0) {
            const alreadyInvoiced = existingItems
                .map((item) => item.tripId)
                .join(', ');
            throw new common_1.ConflictException(`The following trip(s) have already been invoiced: ${alreadyInvoiced}`);
        }
        const trips = await this.prisma.trip.findMany({
            where: { id: { in: tripIds } },
            include: {
                booking: { include: { customer: true } },
                dutySlip: true,
            },
        });
        if (trips.length !== tripIds.length) {
            throw new common_1.NotFoundException('One or more trips not found');
        }
        const customerIds = Array.from(new Set(trips.map((t) => t.booking.customerId)));
        if (customerIds.length > 1) {
            throw new common_1.BadRequestException('All selected trips must belong to the same customer');
        }
        const customerId = customerIds[0];
        const customer = trips[0].booking.customer;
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
        const totalBaseFare = baseFare + extraKm + extraHourCharges;
        const rawDiscount = Number(dto.discount || 0);
        const discount = Math.max(0, Math.min(rawDiscount, totalBaseFare));
        const subtotal = baseFare +
            extraKm +
            extraHourCharges +
            toll +
            parking +
            stateTax +
            mcd +
            nightCharges +
            miscCharges;
        const tenant = await this.prisma.tenant.findUnique({
            where: { id: trips[0].tenantId },
        });
        const companyGst = tenant?.companyGst || '';
        const customerGst = customer.gstNumber || '';
        const getGstStateCode = (gst) => {
            if (!gst)
                return '07';
            const clean = gst.trim();
            const match = clean.match(/^\d{2}/);
            return match ? match[0] : '07';
        };
        const compStateCode = getGstStateCode(companyGst);
        const custStateCode = getGstStateCode(customerGst);
        const isSameState = compStateCode === custStateCode;
        const nonTaxableExtras = toll + parking + mcd + stateTax;
        const gstTaxableAmount = Math.max(0, subtotal - discount - nonTaxableExtras);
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
            }
            else {
                const gstRate = dto.gstRate ?? 5;
                cgstRate = gstRate / 2;
                sgstRate = gstRate / 2;
            }
        }
        else {
            if (custIgst > 0) {
                igstRate = custIgst;
            }
            else if (custCgst > 0 || custSgst > 0) {
                igstRate = custCgst + custSgst;
            }
            else {
                igstRate = dto.gstRate ?? 5;
            }
        }
        const cgstAmount = (gstTaxableAmount * cgstRate) / 100;
        const sgstAmount = (gstTaxableAmount * sgstRate) / 100;
        const igstAmount = (gstTaxableAmount * igstRate) / 100;
        const totalTax = cgstAmount + sgstAmount + igstAmount;
        const isRcm = dto.isRcm !== undefined ? !!dto.isRcm : !!customer.isRcm;
        const totalAmount = isRcm ? subtotal - discount : subtotal - discount + totalTax;
        const dueAmount = totalAmount;
        const startNum = Number(tenant?.invoiceStartingNumber || 1001);
        const prefix = tenant?.invoicePrefix !== undefined ? tenant.invoicePrefix : 'INV-2026-';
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
            }
            else {
                currentInvVal++;
            }
        }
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
                                : new Date(Date.now() + 15 * 24 * 60 * 60 * 1000),
                            status: client_1.InvoiceStatus.UNPAID,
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
                        },
                    });
                    for (const trip of trips) {
                        const tripSubtotal = Number(trip.baseFareCharged) +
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
                            },
                        });
                    }
                    return invoice;
                });
            }
            catch (err) {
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
                }
                catch (err) {
                    console.error(`Failed to auto-heal trip for closed duty slip ${slip.dutySlipNumber}:`, err);
                }
            }
        }
        return this.prisma.trip.findMany({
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
    }
    recalculateInvoiceFields(invoice) {
        if (!invoice || !invoice.items || invoice.items.length === 0) {
            return invoice;
        }
        let baseFare = 0;
        let extraKmCharges = 0;
        let extraHourCharges = 0;
        let toll = 0;
        let parking = 0;
        let nightCharges = 0;
        let miscCharges = 0;
        let stateTax = 0;
        let mcd = 0;
        for (const item of invoice.items) {
            const trip = item.trip;
            if (!trip)
                continue;
            baseFare += Number(trip.baseFareCharged || 0);
            extraKmCharges += Number(trip.extraKmCharged || 0);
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
        const totalBaseFare = baseFare + extraKmCharges + extraHourCharges;
        const discount = Math.min(Math.max(0, Number(invoice.discount || 0)), totalBaseFare);
        const subtotal = baseFare +
            extraKmCharges +
            extraHourCharges +
            toll +
            parking +
            stateTax +
            mcd +
            nightCharges +
            miscCharges;
        const nonTaxableExtras = toll + parking + mcd + stateTax;
        const gstTaxableAmount = Math.max(0, subtotal - discount - nonTaxableExtras);
        const cgstRate = Number(invoice.cgstRate || 0);
        const sgstRate = Number(invoice.sgstRate || 0);
        const igstRate = Number(invoice.igstRate || 0);
        const cgstAmount = (gstTaxableAmount * cgstRate) / 100;
        const sgstAmount = (gstTaxableAmount * sgstRate) / 100;
        const igstAmount = (gstTaxableAmount * igstRate) / 100;
        const totalTax = cgstAmount + sgstAmount + igstAmount;
        const isRcm = !!invoice.isRcm;
        const totalAmount = isRcm
            ? subtotal - discount
            : subtotal - discount + totalTax;
        const dueAmount = Math.max(0, totalAmount - Number(invoice.paidAmount || 0));
        return {
            ...invoice,
            baseFare,
            extraKmCharges,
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
            dueAmount,
        };
    }
    async findAll(query) {
        const page = Number(query.page) || 1;
        const limit = Number(query.limit) || 10;
        const skip = (page - 1) * limit;
        const where = {};
        if (query.status && query.status !== 'ALL') {
            where.status = query.status;
        }
        else {
            where.status = { not: client_1.InvoiceStatus.CANCELLED };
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
        const mappedData = data.map((inv) => this.recalculateInvoiceFields(inv));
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
    async findOne(id) {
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
            throw new common_1.NotFoundException('Invoice not found');
        }
        return this.recalculateInvoiceFields(invoice);
    }
    async update(id, dto) {
        return this.prisma.$transaction(async (tx) => {
            const invoice = await tx.invoice.findUnique({
                where: { id },
            });
            if (!invoice) {
                throw new common_1.NotFoundException('Invoice not found');
            }
            const data = {};
            if (dto.status !== undefined)
                data.status = dto.status;
            if (dto.invoiceDate !== undefined)
                data.invoiceDate = new Date(dto.invoiceDate);
            if (dto.dueDate !== undefined)
                data.dueDate = new Date(dto.dueDate);
            if (dto.isRcm !== undefined)
                data.isRcm = dto.isRcm;
            if (dto.cgstRate !== undefined)
                data.cgstRate = dto.cgstRate;
            if (dto.sgstRate !== undefined)
                data.sgstRate = dto.sgstRate;
            if (dto.igstRate !== undefined)
                data.igstRate = dto.igstRate;
            const baseFare = Number(invoice.baseFare || 0);
            const extraKm = Number(invoice.extraKmCharges || 0);
            const extraHourCharges = Number(invoice.extraHourCharges || 0);
            const totalBaseFare = baseFare + extraKm + extraHourCharges;
            let discount = dto.discount !== undefined
                ? Math.max(0, Number(dto.discount))
                : Number(invoice.discount || 0);
            if (totalBaseFare > 0) {
                discount = Math.min(discount, totalBaseFare);
            }
            data.discount = discount;
            const subtotal = Number(invoice.subtotal);
            const toll = Number(invoice.toll || 0);
            const parking = Number(invoice.parking || 0);
            const mcd = Number(invoice.mcd || 0);
            const stateTax = Number(invoice.stateTax || 0);
            const nonTaxableExtras = toll + parking + mcd + stateTax;
            const gstTaxableAmount = Math.max(0, subtotal - discount - nonTaxableExtras);
            const cgstRate = dto.cgstRate !== undefined
                ? dto.cgstRate
                : Number(invoice.cgstRate || 0);
            const sgstRate = dto.sgstRate !== undefined
                ? dto.sgstRate
                : Number(invoice.sgstRate || 0);
            const igstRate = dto.igstRate !== undefined
                ? dto.igstRate
                : Number(invoice.igstRate || 0);
            const cgstAmount = (gstTaxableAmount * cgstRate) / 100;
            const sgstAmount = (gstTaxableAmount * sgstRate) / 100;
            const igstAmount = (gstTaxableAmount * igstRate) / 100;
            const totalTax = cgstAmount + sgstAmount + igstAmount;
            data.cgstAmount = cgstAmount;
            data.sgstAmount = sgstAmount;
            data.igstAmount = igstAmount;
            data.totalTax = totalTax;
            const isRcm = dto.isRcm !== undefined ? dto.isRcm : !!invoice.isRcm;
            const totalAmount = isRcm
                ? subtotal - discount
                : subtotal - discount + totalTax;
            data.totalAmount = totalAmount;
            const currentPaid = Number(invoice.paidAmount);
            const newPaid = dto.paidAmount !== undefined ? dto.paidAmount : currentPaid;
            const diff = newPaid - currentPaid;
            if (dto.paidAmount !== undefined) {
                data.paidAmount = newPaid;
            }
            const dueAmount = Math.max(0, totalAmount - newPaid);
            data.dueAmount = dueAmount;
            if (dto.status === undefined) {
                if (dueAmount === 0 && totalAmount > 0) {
                    data.status = client_1.InvoiceStatus.PAID;
                }
                else if (newPaid > 0) {
                    data.status = client_1.InvoiceStatus.PARTIALLY_PAID;
                }
                else if (invoice.status !== client_1.InvoiceStatus.CANCELLED &&
                    invoice.status !== client_1.InvoiceStatus.VOID) {
                    data.status = client_1.InvoiceStatus.UNPAID;
                }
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
                    },
                });
            }
            return updated;
        });
    }
    async remove(id) {
        await this.findOne(id);
        return this.prisma.$transaction(async (tx) => {
            await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });
            await tx.payment.deleteMany({ where: { invoiceId: id } });
            return tx.invoice.delete({ where: { id } });
        });
    }
    async cancel(id) {
        const invoice = await this.findOne(id);
        if (invoice.status === client_1.InvoiceStatus.PAID) {
            throw new common_1.BadRequestException('Fully paid invoices cannot be cancelled directly. Please process a refund or payment adjustment first.');
        }
        return this.prisma.$transaction(async (tx) => {
            await tx.invoiceItem.deleteMany({
                where: { invoiceId: id },
            });
            return tx.invoice.update({
                where: { id },
                data: {
                    status: client_1.InvoiceStatus.CANCELLED || client_1.InvoiceStatus.VOID,
                    subtotal: 0,
                    cgstAmount: 0,
                    sgstAmount: 0,
                    igstAmount: 0,
                    totalTax: 0,
                    totalAmount: 0,
                    dueAmount: 0,
                },
            });
        });
    }
    async removeItemFromInvoice(invoiceId, itemId) {
        const invoice = await this.findOne(invoiceId);
        if (invoice.status === client_1.InvoiceStatus.CANCELLED ||
            invoice.status === client_1.InvoiceStatus.VOID) {
            throw new common_1.BadRequestException('Cannot modify items on a cancelled invoice');
        }
        const item = await this.prisma.invoiceItem.findFirst({
            where: { id: itemId, invoiceId },
        });
        if (!item) {
            throw new common_1.NotFoundException('Invoice item not found in this invoice');
        }
        await this.prisma.invoiceItem.delete({
            where: { id: itemId },
        });
        return this.recalculateAndSaveInvoice(invoiceId);
    }
    async addTripsToInvoice(invoiceId, tripIds) {
        const invoice = await this.findOne(invoiceId);
        if (invoice.status === client_1.InvoiceStatus.CANCELLED ||
            invoice.status === client_1.InvoiceStatus.VOID) {
            throw new common_1.BadRequestException('Cannot add items to a cancelled invoice');
        }
        if (!tripIds || tripIds.length === 0) {
            throw new common_1.BadRequestException('At least one trip ID is required');
        }
        const existingItems = await this.prisma.invoiceItem.findMany({
            where: { tripId: { in: tripIds } },
        });
        if (existingItems.length > 0) {
            const alreadyInvoiced = existingItems.map((i) => i.tripId).join(', ');
            throw new common_1.BadRequestException(`Trip(s) already invoiced: ${alreadyInvoiced}`);
        }
        const trips = await this.prisma.trip.findMany({
            where: { id: { in: tripIds } },
            include: {
                booking: { include: { customer: true } },
                dutySlip: true,
            },
        });
        if (trips.length !== tripIds.length) {
            throw new common_1.NotFoundException('One or more trips not found');
        }
        for (const t of trips) {
            if (t.booking.customerId !== invoice.customerId) {
                throw new common_1.BadRequestException('Selected trip does not belong to this customer');
            }
        }
        for (const trip of trips) {
            const tripSubtotal = Number(trip.baseFareCharged) +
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
                },
            });
        }
        return this.recalculateAndSaveInvoice(invoiceId);
    }
    async recalculateAndSaveInvoice(invoiceId) {
        const invoice = await this.prisma.invoice.findUnique({
            where: { id: invoiceId },
            include: {
                customer: true,
                items: {
                    include: {
                        trip: true,
                    },
                },
            },
        });
        if (!invoice)
            throw new common_1.NotFoundException('Invoice not found');
        let baseFare = 0;
        let extraKmCharges = 0;
        let extraHourCharges = 0;
        let toll = 0;
        let parking = 0;
        let stateTax = 0;
        let mcd = 0;
        let nightCharges = 0;
        let miscCharges = 0;
        for (const item of invoice.items) {
            const trip = item.trip;
            if (!trip)
                continue;
            baseFare += Number(trip.baseFareCharged || 0);
            extraKmCharges += Number(trip.extraKmCharged || 0);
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
        const totalBaseFare = baseFare + extraKmCharges + extraHourCharges;
        const discount = Math.min(Math.max(0, Number(invoice.discount || 0)), totalBaseFare);
        const subtotal = baseFare +
            extraKmCharges +
            extraHourCharges +
            toll +
            parking +
            stateTax +
            mcd +
            nightCharges +
            miscCharges;
        const nonTaxableExtras = toll + parking + mcd + stateTax;
        const gstTaxableAmount = Math.max(0, subtotal - discount - nonTaxableExtras);
        const cgstRate = Number(invoice.cgstRate || 0);
        const sgstRate = Number(invoice.sgstRate || 0);
        const igstRate = Number(invoice.igstRate || 0);
        const cgstAmount = (gstTaxableAmount * cgstRate) / 100;
        const sgstAmount = (gstTaxableAmount * sgstRate) / 100;
        const igstAmount = (gstTaxableAmount * igstRate) / 100;
        const totalTax = cgstAmount + sgstAmount + igstAmount;
        const isRcm = !!invoice.isRcm;
        const totalAmount = isRcm
            ? subtotal - discount
            : subtotal - discount + totalTax;
        const paidAmount = Number(invoice.paidAmount || 0);
        const dueAmount = Math.max(0, totalAmount - paidAmount);
        let status = invoice.status;
        if (status !== client_1.InvoiceStatus.CANCELLED &&
            status !== client_1.InvoiceStatus.VOID) {
            if (dueAmount === 0 && totalAmount > 0) {
                status = client_1.InvoiceStatus.PAID;
            }
            else if (paidAmount > 0) {
                status = client_1.InvoiceStatus.PARTIALLY_PAID;
            }
            else {
                status = client_1.InvoiceStatus.UNPAID;
            }
        }
        await this.prisma.invoice.update({
            where: { id: invoiceId },
            data: {
                baseFare,
                extraKmCharges,
                extraHourCharges,
                discount,
                toll,
                parking,
                stateTax,
                mcd,
                nightCharges,
                miscCharges,
                subtotal,
                cgstAmount,
                sgstAmount,
                igstAmount,
                totalTax,
                totalAmount,
                dueAmount,
                status,
            },
        });
        return this.findOne(invoiceId);
    }
    async generatePdf(id) {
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
            throw new common_1.NotFoundException('Invoice not found');
        }
        const tenant = await this.prisma.tenant.findUnique({
            where: { id: invoice.tenantId },
        });
        const tenantRateCards = await this.prisma.rateCard.findMany({
            where: { tenantId: invoice.tenantId, status: 'ACTIVE' },
            include: { vehicleCategory: true },
        });
        const companyName = tenant?.name || 'TRAVEL DREAM';
        const companyAddress = tenant?.companyAddress ||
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
        const primaryColor = tenant?.pdfColorPrimary || '#1E3A8A';
        const isRefined = tenant?.pdfTheme === 'REFINED';
        const showTerms = tenant?.pdfShowTerms !== false;
        const showBank = tenant?.pdfShowBank !== false;
        let fontRegular = 'Helvetica';
        let fontBold = 'Helvetica-Bold';
        if (tenant?.pdfFontFamily === 'Times-Roman') {
            fontRegular = 'Times-Roman';
            fontBold = 'Times-Bold';
        }
        else if (tenant?.pdfFontFamily === 'Courier') {
            fontRegular = 'Courier';
            fontBold = 'Courier-Bold';
        }
        const [logoBuffer, badgeBuffer, signatureBuffer, fallbackLogoBuffer] = await Promise.all([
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
                    }
                    catch (e) {
                        console.warn('Failed to fetch logo from URL:', logoUrl, e.message);
                    }
                }
                else {
                    try {
                        const fs = require('fs');
                        const cleanPath = logoUrl.replace(/^\//, '');
                        const pathsToTry = [
                            path.resolve(__dirname, '..', 'assets', cleanPath),
                            path.resolve(__dirname, '..', '..', 'frontend', 'public', cleanPath),
                            path.resolve(__dirname, '..', '..', '..', 'frontend', 'public', cleanPath),
                            path.resolve(logoUrl),
                        ];
                        for (const p of pathsToTry) {
                            if (fs.existsSync(p)) {
                                return fs.readFileSync(p);
                            }
                        }
                    }
                    catch (e) {
                        console.warn('Failed to read logo from local path:', logoUrl, e.message);
                    }
                }
                return null;
            })(),
            (async () => {
                const badgeUrl = 'https://res.cloudinary.com/dletrtogt/image/upload/v1718363717/satisfaction_guaranteed.png';
                try {
                    const res = await fetch(badgeUrl, {
                        signal: AbortSignal.timeout(3000),
                    });
                    if (res.ok) {
                        return Buffer.from(await res.arrayBuffer());
                    }
                }
                catch (e) {
                    console.warn('Failed to fetch satisfaction badge:', e.message);
                }
                return null;
            })(),
            (async () => {
                const sigUrl = tenant?.digitalSignatureUrl;
                if (!sigUrl)
                    return null;
                if (sigUrl.startsWith('data:image/')) {
                    try {
                        const base64Data = sigUrl.split(',')[1];
                        if (base64Data)
                            return Buffer.from(base64Data, 'base64');
                    }
                    catch (e) {
                        console.warn('Failed to parse base64 digital signature:', e.message);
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
                    }
                    catch (e) {
                        console.warn('Failed to fetch digital signature from URL:', sigUrl, e.message);
                    }
                }
                try {
                    const fs = require('fs');
                    const cleanPath = sigUrl.replace(/^\//, '');
                    const pathsToTry = [
                        path.resolve(__dirname, '..', 'assets', cleanPath),
                        path.resolve(__dirname, '..', '..', 'frontend', 'public', cleanPath),
                        path.resolve(__dirname, '..', '..', '..', 'frontend', 'public', cleanPath),
                        path.resolve(cleanPath),
                        path.resolve(sigUrl),
                    ];
                    for (const p of pathsToTry) {
                        if (fs.existsSync(p)) {
                            return fs.readFileSync(p);
                        }
                    }
                }
                catch (e) {
                    console.warn('Failed to read digital signature from local path:', sigUrl, e.message);
                }
                return null;
            })(),
            (async () => {
                try {
                    const fs = require('fs');
                    const fallbackPaths = [
                        path.resolve(__dirname, '..', 'assets', 'logo.png'),
                        path.resolve(__dirname, '..', '..', 'frontend', 'public', 'logo.png'),
                        path.resolve(__dirname, '..', '..', '..', 'frontend', 'public', 'logo.png'),
                    ];
                    for (const p of fallbackPaths) {
                        if (fs.existsSync(p)) {
                            return await fs.promises.readFile(p);
                        }
                    }
                }
                catch (e) {
                    console.warn('Failed to pre-load fallback logo:', e);
                }
                return null;
            })(),
        ]);
        const parsedInvoice = this.recalculateInvoiceFields(invoice);
        return new Promise((resolve, reject) => {
            const doc = new pdfkit_1.default({ margin: 50, size: 'A4' });
            const chunks = [];
            doc.on('data', (chunk) => chunks.push(chunk));
            doc.on('end', () => resolve(Buffer.concat(chunks)));
            doc.on('error', (err) => reject(err));
            let pageNum = 1;
            const drawHeader = (pNum) => {
                const oldBottomMargin = doc.page.margins.bottom;
                doc.page.margins.bottom = 10;
                doc
                    .fillColor('#64748B')
                    .fontSize(7.5)
                    .font(fontRegular)
                    .text(`Page ${pNum}`, 50, 810, { align: 'right', width: 495 });
                doc.page.margins.bottom = oldBottomMargin;
                const titleStr = (tenant?.invoiceTitle || 'TAX INVOICE').toUpperCase();
                let hasDrawnLogo = false;
                if (logoBuffer && !tenant?.hideLogoOnPdf) {
                    try {
                        doc.image(logoBuffer, 50, 18, {
                            width: 90,
                            height: 42,
                            fit: [90, 42],
                        });
                        hasDrawnLogo = true;
                    }
                    catch (e) {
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
                    }
                    catch (fallbackErr) {
                        console.warn('Failed to draw fallback logo:', fallbackErr);
                    }
                }
                doc
                    .fillColor('#000000')
                    .fontSize(10)
                    .font(fontBold)
                    .text(titleStr, 150, 18, {
                    align: 'center',
                    width: 295,
                    underline: true,
                });
                const companyNameColor = tenant?.pdfColorCompanyName || '#E11D48';
                doc
                    .fillColor(companyNameColor)
                    .fontSize(22)
                    .font(fontBold)
                    .text(companyName.toUpperCase(), 150, 30, {
                    align: 'center',
                    width: 295,
                });
                if (badgeBuffer) {
                    try {
                        doc.image(badgeBuffer, 455, 18, {
                            width: 90,
                            height: 42,
                            fit: [90, 42],
                        });
                    }
                    catch (e) {
                        console.warn('Failed to draw satisfaction badge:', e);
                    }
                }
                doc.moveTo(50, 65).lineTo(545, 65).lineWidth(0.5).stroke('#CBD5E1');
                const gridY = 70;
                doc.rect(50, gridY, 495, 55).stroke('#CBD5E1');
                doc
                    .moveTo(175, gridY)
                    .lineTo(175, gridY + 55)
                    .stroke('#CBD5E1');
                doc
                    .moveTo(380, gridY)
                    .lineTo(380, gridY + 55)
                    .stroke('#CBD5E1');
                doc.fillColor(primaryColor).fontSize(7.5).font(fontBold);
                doc.text('GSTIN.:', 55, gridY + 5);
                doc.text('SAC NO.:', 55, gridY + 15);
                doc.text('PAN NO.:', 55, gridY + 25);
                doc.text('STATE CODE:', 55, gridY + 35);
                doc.text('S.T.Ctgry:', 55, gridY + 45);
                doc.fillColor('#0E1218').font(fontRegular);
                doc.text(companyGst, 105, gridY + 5);
                doc.text(sacNo, 105, gridY + 15);
                doc.text(companyPan, 105, gridY + 25);
                doc.text(companyGst.substring(0, 2) || '07', 115, gridY + 35);
                doc.text(serviceCategory, 105, gridY + 45);
                doc.fillColor('#0E1218').font(fontRegular).fontSize(7.5);
                doc.text(companyAddress, 180, gridY + 5, { width: 195 });
                doc
                    .fillColor(primaryColor)
                    .font(fontBold)
                    .text('Email ID:', 180, gridY + 42);
                doc
                    .fillColor('#0E1218')
                    .font(fontRegular)
                    .text(companyEmail, 220, gridY + 42);
                doc
                    .fillColor(primaryColor)
                    .font(fontBold)
                    .text('Contact No.:', 385, gridY + 5);
                doc.fillColor('#0E1218').font(fontRegular);
                const contactLines = companyPhone.split('\n');
                let contactY = gridY + 15;
                for (const line of contactLines) {
                    doc.text(line, 435, contactY);
                    contactY += 10;
                }
                const billY = 130;
                doc.rect(50, billY, 495, 65).stroke('#CBD5E1');
                doc
                    .moveTo(350, billY)
                    .lineTo(350, billY + 65)
                    .stroke('#CBD5E1');
                doc.fillColor(primaryColor).font(fontBold).fontSize(8);
                doc.text('Client Name :', 55, billY + 5);
                doc.text('Address :', 55, billY + 15);
                doc.text('G.S.T. IN :', 55, billY + 40);
                doc.text('PAN No :', 55, billY + 49);
                doc.text('State Code :', 55, billY + 57);
                doc.fillColor(primaryColor).font(fontBold);
                doc.text(parsedInvoice.customer.name, 115, billY + 5);
                doc.fillColor('#0E1218').font(fontRegular);
                doc.text(parsedInvoice.customer.billingAddress, 115, billY + 15, {
                    width: 230,
                });
                doc.text(parsedInvoice.customer.gstNumber || 'N/A', 115, billY + 40);
                doc.text(parsedInvoice.customer.gstNumber
                    ? parsedInvoice.customer.gstNumber.substring(2, 12)
                    : 'N/A', 115, billY + 49);
                doc.text(parsedInvoice.customer.gstNumber
                    ? parsedInvoice.customer.gstNumber.substring(0, 2)
                    : 'N/A', 115, billY + 57);
                doc.fillColor(primaryColor).font(fontBold);
                doc.text('Bill No. :', 355, billY + 5);
                doc.text('Bill Date :', 355, billY + 18);
                doc.fillColor('#0E1218').font(fontRegular);
                doc.text(parsedInvoice.invoiceNumber, 405, billY + 5);
                doc.text(new Date(parsedInvoice.invoiceDate).toLocaleDateString('en-GB'), 405, billY + 18);
                const tableHeaderY = 200;
                const tableHeaderBg = tenant?.pdfColorTableHeaderBg || primaryColor;
                const tableHeaderText = tenant?.pdfColorTableHeaderText || '#FFFFFF';
                doc.rect(50, tableHeaderY, 495, 20).fill(tableHeaderBg);
                doc.fillColor(tableHeaderText).fontSize(8.5).font(fontBold);
                doc.text('Date/D.S. No.', 52, tableHeaderY + 6, {
                    width: 61,
                    align: 'center',
                });
                doc.text('Vehicle Detail', 117, tableHeaderY + 6, {
                    width: 56,
                    align: 'center',
                });
                doc.text('Duty Description / Particulars', 178, tableHeaderY + 6);
                doc.text('Rate', 437, tableHeaderY + 6, { width: 51, align: 'center' });
                doc.text('Amount', 492, tableHeaderY + 6, {
                    width: 51,
                    align: 'center',
                });
                doc.fillColor('#000000');
            };
            drawHeader(pageNum);
            let currentY = 220;
            const bottomLimit = 730;
            if (parsedInvoice.items && parsedInvoice.items.length > 0) {
                for (let idx = 0; idx < parsedInvoice.items.length; idx++) {
                    const item = parsedInvoice.items[idx];
                    const trip = item.trip;
                    if (!trip)
                        continue;
                    const ds = trip.dutySlip;
                    const booking = trip.booking;
                    const startDateRaw = ds?.reportingTime || ds?.startDateTime || trip?.startDateTime || booking?.pickupDate;
                    const endDateRaw = ds?.endDateTime || trip?.endDateTime;
                    const formatDateStr = (dt) => {
                        if (!dt)
                            return '';
                        const d = new Date(dt);
                        if (isNaN(d.getTime()))
                            return '';
                        return d.toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata' });
                    };
                    const startDateStr = formatDateStr(startDateRaw);
                    const endDateStr = formatDateStr(endDateRaw);
                    const rawDsNo = ds.dutySlipNumber || '';
                    const dsNo = rawDsNo.replace(/^(DS|BK|INV)-/i, '').replace(/^20\d\d-/, '');
                    const dateLines = [];
                    if (startDateStr && endDateStr && startDateStr !== endDateStr) {
                        dateLines.push(startDateStr);
                        dateLines.push('To');
                        dateLines.push(endDateStr);
                        dateLines.push(dsNo);
                    }
                    else {
                        if (startDateStr)
                            dateLines.push(startDateStr);
                        dateLines.push(dsNo);
                    }
                    const vehicleModel = ds.vehicle.model.split(' ')[0] || ds.vehicle.vehicleType;
                    const vehicleNo = ds.vehicle.vehicleNumber.slice(-4);
                    const particularsRows = [];
                    const empId = booking.employeeId || ds.employeeId;
                    if (empId) {
                        particularsRows.push({ label: `Emp Id - ${empId}` });
                    }
                    const rawGuest = (ds.guestName ||
                        booking.guestName ||
                        '').trim();
                    if (rawGuest) {
                        const salutation = ds.guestSalutation || booking.guestSalutation;
                        const guestVal = (salutation ? salutation.trim() + ' ' : '') + rawGuest;
                        particularsRows.push({ label: `Guest - ${guestVal}` });
                    }
                    const defaultRoute = `${booking.pickupLocation.toUpperCase()} TO ${booking.dropLocation.toUpperCase()}`;
                    let customParticulars = [];
                    let isFlexibleDuty = false;
                    let userRemarksText = (ds.remarks || booking.remarks || '').trim();
                    let flexibleMiscCharges = 0;
                    let parsedPackageKm = null;
                    let parsedPackageHours = null;
                    let parsedRateCardId = null;
                    let persistedBilledKm = null;
                    let persistedBilledHours = null;
                    let persistedExtraKmRate = null;
                    let persistedExtraHourRate = null;
                    let persistedNightUnits = null;
                    let pricingData = null;
                    const savedPricingSnapshot = ds.pricingSnapshot;
                    if (savedPricingSnapshot &&
                        typeof savedPricingSnapshot === 'object' &&
                        !Array.isArray(savedPricingSnapshot)) {
                        pricingData = savedPricingSnapshot;
                    }
                    else if (userRemarksText.startsWith('{')) {
                        try {
                            const legacyPricingData = JSON.parse(userRemarksText);
                            if (legacyPricingData &&
                                typeof legacyPricingData === 'object' &&
                                !Array.isArray(legacyPricingData)) {
                                pricingData = legacyPricingData;
                            }
                        }
                        catch {
                            pricingData = null;
                        }
                    }
                    if (pricingData) {
                        const savedItems = pricingData.items;
                        if (pricingData.isFlexible === true &&
                            Array.isArray(savedItems)) {
                            isFlexibleDuty = true;
                        }
                        if (Array.isArray(savedItems)) {
                            customParticulars = savedItems;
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
                        if (formData &&
                            typeof formData === 'object' &&
                            !Array.isArray(formData)) {
                            const savedFormData = formData;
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
                            if (persistedNightUnits === null &&
                                Number.isFinite(nightUnits) &&
                                nightUnits > 0) {
                                persistedNightUnits = Math.round(nightUnits);
                            }
                        }
                    }
                    const vCatName = ds?.vehicle?.vehicleType || ds?.vehicle?.model;
                    const reqType = booking.vehicleTypeRequired;
                    const allCustCards = booking.customer?.rateCards || [];
                    const allCandidateCards = [...allCustCards, ...(tenantRateCards || [])];
                    let rc = parsedRateCardId
                        ? allCandidateCards.find((r) => r.id === parsedRateCardId)
                        : null;
                    if (!rc) {
                        rc = allCandidateCards.find((r) => (r.vehicleCategory?.name?.toLowerCase() === vCatName?.toLowerCase() ||
                            r.vehicleCategory?.name?.toLowerCase() === reqType?.toLowerCase()) &&
                            (Number(r.fullDayRate) === Number(trip.baseFareCharged) ||
                                Number(r.halfDayRate) === Number(trip.baseFareCharged)) &&
                            r.customerId === booking.customerId);
                    }
                    if (!rc) {
                        rc = allCustCards.find((r) => Number(r.fullDayRate) === Number(trip.baseFareCharged) ||
                            Number(r.halfDayRate) === Number(trip.baseFareCharged));
                    }
                    if (!rc) {
                        rc = (tenantRateCards || []).find((r) => (r.vehicleCategory?.name?.toLowerCase() === vCatName?.toLowerCase() ||
                            r.vehicleCategory?.name?.toLowerCase() === reqType?.toLowerCase()) &&
                            (Number(r.fullDayRate) === Number(trip.baseFareCharged) ||
                                Number(r.halfDayRate) === Number(trip.baseFareCharged)));
                    }
                    if (!rc) {
                        const custMatches = allCustCards.filter((r) => r.vehicleCategory?.name?.toLowerCase() === vCatName?.toLowerCase() ||
                            r.vehicleCategory?.name?.toLowerCase() === reqType?.toLowerCase());
                        rc = custMatches[custMatches.length - 1];
                    }
                    if (!rc) {
                        const tenantMatches = (tenantRateCards || []).filter((r) => r.vehicleCategory?.name?.toLowerCase() === vCatName?.toLowerCase() ||
                            r.vehicleCategory?.name?.toLowerCase() === reqType?.toLowerCase());
                        rc = tenantMatches[tenantMatches.length - 1] || allCandidateCards[0];
                    }
                    const totalDays = Math.max(1, Number(trip.totalDays) || 1);
                    let dutyTypeName = 'LOCAL DUTY';
                    if (booking.tripType === client_1.TripType.OUTSTATION) {
                        dutyTypeName = 'OUTSTATION DUTY';
                    }
                    else if (booking.tripType === client_1.TripType.AIRPORT_TRANSFER) {
                        dutyTypeName = 'TRANSFER (AIRPORT / RAILWAY)';
                    }
                    if (isFlexibleDuty) {
                        if (booking.tripType === client_1.TripType.OUTSTATION && userRemarksText) {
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
                    }
                    else if (booking.tripType === client_1.TripType.OUTSTATION) {
                        particularsRows.push({
                            label: `OUTSTATION : ${trip.totalKm} KM & ${totalDays} DAY(S)`,
                        });
                        if (userRemarksText) {
                            particularsRows.push({ label: userRemarksText.toUpperCase() });
                        }
                        else {
                            particularsRows.push({ label: defaultRoute });
                        }
                        const minKmDay = Number(rc?.minKmPerDay) || 250;
                        particularsRows.push({
                            label: `( As Per ${minKmDay} Km per Day min. running limit )`,
                        });
                    }
                    else if (booking.tripType === client_1.TripType.HOURLY_RENTAL) {
                    }
                    else {
                        particularsRows.push({
                            label: `${dutyTypeName} : ${trip.totalKm} Kms & ${Number(trip.totalHours || 0).toFixed(2)} Hrs. Duty`,
                        });
                    }
                    if (!isFlexibleDuty) {
                        let baseKm = 120;
                        let baseHr = 12;
                        if (booking.tripType === client_1.TripType.OUTSTATION) {
                            baseKm = totalDays * (Number(rc?.minKmPerDay) || 250);
                            baseHr = 24 * totalDays;
                        }
                        else if (booking.tripType === client_1.TripType.AIRPORT_TRANSFER ||
                            (Number(trip.baseFareCharged) > 0 &&
                                Number(rc?.halfDayRate) > 0 &&
                                Number(trip.baseFareCharged) === Number(rc?.halfDayRate) &&
                                Number(rc?.halfDayRate) !== Number(rc?.fullDayRate))) {
                            baseKm = Number(rc?.minKm) || 40;
                            baseHr = Number(rc?.minHr) || 4;
                        }
                        else if (parsedPackageKm && parsedPackageHours) {
                            baseKm = parsedPackageKm;
                            baseHr = parsedPackageHours;
                        }
                        else {
                            const cardKm = Number(rc?.fullKm || rc?.minKm || rc?.includedKm);
                            const cardHr = Number(rc?.fullHr || rc?.minHr);
                            baseKm = cardKm > 0 ? cardKm : 120;
                            baseHr = cardHr > 0 ? cardHr : 12;
                        }
                        particularsRows.push({
                            label: booking.tripType === client_1.TripType.OUTSTATION
                                ? `UPTO ${baseKm} Kms. & ${totalDays} Days Duty`
                                : `UPTO ${baseKm} Kms. & ${baseHr} Hrs Duty`,
                            rate: Number(trip.baseFareCharged).toFixed(2),
                            amount: Number(trip.baseFareCharged).toFixed(2),
                        });
                        if (Number(trip.extraKmCharged) > 0) {
                            const billableKm = persistedBilledKm ?? Number(trip.totalKm);
                            const extraKmQty = Math.max(0, billableKm - baseKm);
                            const extraKmRate = persistedExtraKmRate ||
                                (extraKmQty > 0
                                    ? Number(trip.extraKmCharged) / extraKmQty
                                    : Number(rc?.extraKmRate || 14));
                            const displayQty = extraKmQty > 0
                                ? extraKmQty
                                : Number(trip.extraKmCharged) / extraKmRate;
                            particularsRows.push({
                                label: `Extra Km ${displayQty.toFixed(2)} @`,
                                rate: extraKmRate.toFixed(2),
                                amount: Number(trip.extraKmCharged).toFixed(2),
                            });
                        }
                        if (Number(trip.extraHoursCharged) > 0) {
                            const billableHours = persistedBilledHours ?? Number(trip.totalHours || 0);
                            const extraHrsQty = Math.max(0, billableHours - baseHr);
                            const extraHrsRate = persistedExtraHourRate ||
                                (extraHrsQty > 0
                                    ? Number(trip.extraHoursCharged) / extraHrsQty
                                    : Number(rc?.extraHourRate || 150));
                            const displayHrsQty = extraHrsQty > 0
                                ? extraHrsQty
                                : Number(trip.extraHoursCharged) / extraHrsRate;
                            particularsRows.push({
                                label: `Extra Hrs ${displayHrsQty.toFixed(2)} @`,
                                rate: extraHrsRate.toFixed(2),
                                amount: Number(trip.extraHoursCharged).toFixed(2),
                            });
                        }
                        if (Number(trip.driverAllowance) > 0) {
                            const daTotal = Number(trip.driverAllowance);
                            const daRate = daTotal / totalDays;
                            particularsRows.push({
                                label: `DRIVER ALLOWANCE ${totalDays} DAY(S) @`,
                                rate: daRate.toFixed(2),
                                amount: daTotal.toFixed(2),
                            });
                        }
                        if (Number(trip.nightChargesCharged) > 0) {
                            const nightTotal = Number(trip.nightChargesCharged);
                            const fallbackNightRate = Number(rc?.nightCharge);
                            const roundedUnits = fallbackNightRate > 0
                                ? Math.round(nightTotal / fallbackNightRate)
                                : 1;
                            const inferredUnits = fallbackNightRate > 0 &&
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
                    let actualMiscCharges = Number(trip.miscChargesCharged || trip.extraCharges || 0);
                    if (isFlexibleDuty) {
                        const customSum = customParticulars.reduce((s, i) => s + (Number(i.amount) || 0), 0);
                        if (flexibleMiscCharges > 0 ||
                            Math.abs(actualMiscCharges - customSum) < 0.01) {
                            actualMiscCharges = flexibleMiscCharges;
                        }
                    }
                    if (actualMiscCharges > 0) {
                        particularsRows.push({
                            label: 'Other/Misc Charges',
                            amount: actualMiscCharges.toFixed(2),
                        });
                    }
                    const tripSubtotal = Number(trip.baseFareCharged || 0) +
                        Number(trip.extraKmCharged || 0) +
                        Number(trip.toll || 0) +
                        Number(trip.parking || 0) +
                        Number(trip.stateTaxCharged || 0) +
                        Number(trip.mcdCharged || 0) +
                        Number(trip.nightChargesCharged || 0) +
                        Number(trip.extraHoursCharged || 0) +
                        Number(trip.driverAllowance || 0) +
                        actualMiscCharges;
                    particularsRows.push({
                        label: 'DUTY SLIP TOTAL',
                        amount: tripSubtotal.toFixed(2),
                    });
                    const rowHeight = particularsRows.length * 11 + 10;
                    const isLastItem = idx === parsedInvoice.items.length - 1;
                    const limit = isLastItem ? 550 : bottomLimit;
                    if (currentY > 220 && currentY + rowHeight > limit) {
                        doc.moveTo(50, currentY).lineTo(545, currentY).stroke('#CBD5E1');
                        doc
                            .fillColor('#64748B')
                            .font(fontBold)
                            .fontSize(8)
                            .text('Continued........', 450, currentY + 10);
                        doc.addPage();
                        pageNum++;
                        drawHeader(pageNum);
                        currentY = 220;
                    }
                    doc.rect(50, currentY, 495, rowHeight).stroke('#CBD5E1');
                    if (!isRefined) {
                        doc
                            .moveTo(115, currentY)
                            .lineTo(115, currentY + rowHeight)
                            .stroke('#F1F5F9');
                        doc
                            .moveTo(175, currentY)
                            .lineTo(175, currentY + rowHeight)
                            .stroke('#F1F5F9');
                        doc
                            .moveTo(435, currentY)
                            .lineTo(435, currentY + rowHeight)
                            .stroke('#F1F5F9');
                        doc
                            .moveTo(490, currentY)
                            .lineTo(490, currentY + rowHeight)
                            .stroke('#F1F5F9');
                    }
                    doc.fillColor('#0E1218').font(fontBold).fontSize(7.5);
                    let dateY = currentY + 4;
                    for (const line of dateLines) {
                        if (line) {
                            doc.text(line, 52, dateY, { width: 61, align: 'center' });
                            dateY += 9.5;
                        }
                    }
                    doc.text(vehicleModel.toUpperCase(), 117, currentY + 5, {
                        width: 56,
                        align: 'center',
                    });
                    doc.text(vehicleNo, 117, currentY + 16, {
                        width: 56,
                        align: 'center',
                    });
                    let particularsY = currentY + 5;
                    for (const subRow of particularsRows) {
                        if (subRow.label === 'DUTY SLIP TOTAL') {
                            doc
                                .moveTo(175, particularsY - 2)
                                .lineTo(545, particularsY - 2)
                                .lineWidth(0.5)
                                .stroke('#CBD5E1');
                        }
                        doc.fillColor(subRow.label === 'DUTY SLIP TOTAL' ? primaryColor : '#0E1218');
                        doc
                            .font(subRow.rate ||
                            subRow.amount ||
                            subRow.label === 'DUTY SLIP TOTAL'
                            ? fontBold
                            : fontRegular)
                            .fontSize(8);
                        doc.text(subRow.label, 180, particularsY);
                        if (subRow.rate) {
                            doc.text(subRow.rate, 437, particularsY, {
                                width: 51,
                                align: 'right',
                            });
                        }
                        if (subRow.amount) {
                            doc.text(subRow.amount, 492, particularsY, {
                                width: 51,
                                align: 'right',
                            });
                        }
                        particularsY += 11;
                    }
                    currentY += rowHeight;
                }
            }
            if (currentY < 550) {
                const remainingH = 550 - currentY;
                doc.rect(50, currentY, 495, remainingH).stroke('#CBD5E1');
                if (!isRefined) {
                    doc.moveTo(115, currentY).lineTo(115, 550).stroke('#F1F5F9');
                    doc.moveTo(175, currentY).lineTo(175, 550).stroke('#F1F5F9');
                    doc.moveTo(435, currentY).lineTo(435, 550).stroke('#F1F5F9');
                    doc.moveTo(490, currentY).lineTo(490, 550).stroke('#F1F5F9');
                }
                currentY = 550;
            }
            const footerY = currentY;
            const totalSlipsEnclosed = parsedInvoice.items.length;
            let amountColSum = 0;
            let tollParkingTaxSum = 0;
            for (const item of parsedInvoice.items) {
                const trip = item.trip;
                if (!trip)
                    continue;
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
            const discountVal = Number(parsedInvoice.discount || 0);
            const hasDiscount = discountVal > 0;
            const summaryBoxHeight = hasDiscount ? 94 : 82;
            doc.rect(50, footerY, 495, summaryBoxHeight).stroke('#CBD5E1');
            doc
                .moveTo(350, footerY)
                .lineTo(350, footerY + summaryBoxHeight)
                .stroke('#CBD5E1');
            doc.fillColor(primaryColor).font(fontBold).fontSize(8.5);
            doc.text('TOTAL DUTY SLIP ENCLOSE', 55, footerY + 5);
            doc.fillColor('#0E1218').text(`${totalSlipsEnclosed}`, 215, footerY + 5);
            let summaryRightY = footerY + 5;
            doc.fillColor(primaryColor).text('TOTAL AMOUNT', 355, summaryRightY);
            doc.fillColor('#0E1218').text(amountColSum.toFixed(2), 480, summaryRightY, {
                width: 60,
                align: 'right',
            });
            summaryRightY += 12;
            if (hasDiscount) {
                doc.fillColor('#DC2626').text('LESS: DISCOUNT', 355, summaryRightY);
                doc.fillColor('#DC2626').text(`- ${discountVal.toFixed(2)}`, 480, summaryRightY, {
                    width: 60,
                    align: 'right',
                });
                summaryRightY += 12;
            }
            if (showBank) {
                doc
                    .fillColor(primaryColor)
                    .fontSize(8)
                    .font(fontBold)
                    .text('BANK DETAILS:', 55, footerY + 15);
                doc.fillColor('#0E1218').font(fontRegular).fontSize(7.5);
                doc.text(`A/c Name: ${bankAccountHolder}`, 55, footerY + 25, {
                    width: 130,
                    ellipsis: true,
                });
                doc.text(`Bank Name: ${bankName}`, 55, footerY + 35, {
                    width: 130,
                    ellipsis: true,
                });
                doc.text(`A/c No: ${bankAccountNo}`, 190, footerY + 25);
                doc.text(`IFSC: ${bankIfsc}`, 190, footerY + 35);
                doc.text(`Branch: ${bankBranch}`, 190, footerY + 45);
            }
            const isRcm = !!parsedInvoice.isRcm;
            if (isRcm) {
                doc
                    .fillColor('#E11D48')
                    .fontSize(6.5)
                    .font(fontBold)
                    .text('RCM: As per Notification No. 22/2019-Central Tax (Rate), GST is payable by the recipient.', 55, footerY + 57, { width: 290 });
                let rcmBreakupText = '';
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
                }
                else {
                    const cRateStr = cgstRate || 2.5;
                    const sRateStr = sgstRate || 2.5;
                    rcmBreakupText = `CGST( @ ${cRateStr} % ) : ${cgstAmt.toFixed(2)}    SGST( @ ${sRateStr} % ) : ${sgstAmt.toFixed(2)}    Total : ${totalTaxAmt.toFixed(2)}`;
                }
                if (rcmBreakupText) {
                    doc
                        .fillColor('#0E1218')
                        .fontSize(7)
                        .font(fontBold)
                        .text(rcmBreakupText, 55, footerY + 68, { width: 290 });
                }
            }
            doc
                .fillColor(primaryColor)
                .fontSize(8.5)
                .text('Parking/TollTax Detail', 355, summaryRightY);
            doc
                .fillColor('#0E1218')
                .text(tollParkingTaxSum.toFixed(2), 480, summaryRightY, {
                width: 60,
                align: 'right',
            });
            summaryRightY += 12;
            if (!isRcm) {
                let gstLineY = summaryRightY;
                if (Number(parsedInvoice.cgstAmount) > 0) {
                    doc
                        .fillColor(primaryColor)
                        .text(`CGST( @ ${Number(parsedInvoice.cgstRate)} % )`, 355, gstLineY);
                    doc
                        .fillColor('#0E1218')
                        .text(Number(parsedInvoice.cgstAmount).toFixed(2), 480, gstLineY, {
                        width: 60,
                        align: 'right',
                    });
                    gstLineY += 12;
                    doc
                        .fillColor(primaryColor)
                        .text(`SGST( @ ${Number(parsedInvoice.sgstRate)} % )`, 355, gstLineY);
                    doc
                        .fillColor('#0E1218')
                        .text(Number(parsedInvoice.sgstAmount).toFixed(2), 480, gstLineY, {
                        width: 60,
                        align: 'right',
                    });
                }
                else if (Number(parsedInvoice.igstAmount) > 0) {
                    doc
                        .fillColor(primaryColor)
                        .text(`IGST( @ ${Number(parsedInvoice.igstRate)} % )`, 355, gstLineY);
                    doc
                        .fillColor('#0E1218')
                        .text(Number(parsedInvoice.igstAmount).toFixed(2), 480, gstLineY, {
                        width: 60,
                        align: 'right',
                    });
                }
            }
            const paidAmountVal = Number(parsedInvoice.paidAmount || 0);
            const dueAmountVal = Number(parsedInvoice.dueAmount || 0);
            const hasPayment = paidAmountVal > 0;
            const totalBoxHeight = hasPayment ? 42 : 30;
            const totalBoxY = footerY + summaryBoxHeight;
            doc.rect(50, totalBoxY, 495, totalBoxHeight).stroke('#CBD5E1');
            doc
                .moveTo(350, totalBoxY)
                .lineTo(350, totalBoxY + totalBoxHeight)
                .stroke('#CBD5E1');
            const grandTotal = Number(parsedInvoice.totalAmount);
            const amountInWords = numberToWords(grandTotal);
            doc.fillColor('#475569').font(fontBold).fontSize(7.5);
            doc.text(amountInWords, 55, totalBoxY + 8, { width: 285 });
            if (hasPayment) {
                doc.fillColor(primaryColor).fontSize(7.5).font(fontBold);
                doc.text('TOTAL AMOUNT:', 355, totalBoxY + 5);
                doc
                    .fillColor('#0F172A')
                    .text(grandTotal.toFixed(2), 480, totalBoxY + 5, {
                    width: 60,
                    align: 'right',
                });
                doc.fillColor('#15803D').fontSize(7.5).font(fontBold);
                doc.text('LESS: RECEIVED:', 355, totalBoxY + 16);
                doc.text(`-${paidAmountVal.toFixed(2)}`, 480, totalBoxY + 16, {
                    width: 60,
                    align: 'right',
                });
                doc
                    .moveTo(350, totalBoxY + 27)
                    .lineTo(545, totalBoxY + 27)
                    .stroke('#CBD5E1');
                doc
                    .fillColor(dueAmountVal > 0 ? '#B91C1C' : '#15803D')
                    .fontSize(8.5)
                    .font(fontBold);
                doc.text(dueAmountVal > 0 ? 'BALANCE DUE:' : 'NET DUE (PAID):', 355, totalBoxY + 30);
                doc.text(dueAmountVal.toFixed(2), 480, totalBoxY + 30, {
                    width: 60,
                    align: 'right',
                });
            }
            else {
                if (isRefined) {
                    doc.rect(350, totalBoxY, 195, 30).fill(primaryColor);
                    doc
                        .fillColor('#FFFFFF')
                        .fontSize(9)
                        .font(fontBold)
                        .text('NET AMOUNT', 355, totalBoxY + 10);
                    doc.text(grandTotal.toFixed(2), 480, totalBoxY + 10, {
                        width: 60,
                        align: 'right',
                    });
                }
                else {
                    doc
                        .fillColor(primaryColor)
                        .fontSize(9)
                        .font(fontBold)
                        .text('NET AMOUNT', 355, totalBoxY + 10);
                    doc.text(grandTotal.toFixed(2), 480, totalBoxY + 10, {
                        width: 60,
                        align: 'right',
                    });
                }
            }
            const termsY = totalBoxY + totalBoxHeight + 5;
            if (showTerms) {
                const customTerms = tenant?.termsAndConditions ||
                    'E. & O.E. Subject to Delhi Jurisdiction.\n' +
                        'Our Responsibility of the signed duty slip resets till we handover them to you with the bill.\n' +
                        'Interest chargable on bills not paid on presentation @ 18% p.a.\n' +
                        'Passengers Tax, Toll tax, Interstate taxes, Car parking Etc. will be charged on actual basis on production of receipts.\n' +
                        'GST, if Applicable will be charged extra. A subsequent bill will be issued for the same.\n' +
                        'In case of discrepancy , Kindly return the bill for necessary correction within 10 days or it shall be treated as O.K. and you shall be liable to pay the full amount.';
                doc
                    .fillColor(primaryColor)
                    .font(fontBold)
                    .fontSize(8.5)
                    .text('Terms & Condition', 55, termsY);
                doc
                    .fillColor('#0E1218')
                    .font(fontRegular)
                    .fontSize(7.5)
                    .text(customTerms, 55, termsY + 12, { width: 330, lineGap: 1.5 });
            }
            doc
                .fillColor(primaryColor)
                .font(fontBold)
                .fontSize(9)
                .text(companyName.toUpperCase(), 395, termsY + 5, {
                align: 'center',
                width: 150,
            });
            doc.fillColor('#040ac1ff');
            if (signatureBuffer) {
                try {
                    doc.image(signatureBuffer, 390, termsY + 20, {
                        width: 150,
                        height: 48,
                        fit: [150, 48],
                    });
                }
                catch (e) {
                    console.warn('Failed to draw signature image:', e);
                    doc.rect(390, termsY + 20, 150, 48).stroke('#CBD5E1');
                    doc
                        .fillColor('#94A3B8')
                        .fontSize(8)
                        .font(fontRegular)
                        .text('Digital Signature', 390, termsY + 38, {
                        align: 'center',
                        width: 150,
                    });
                }
            }
            else {
                doc.rect(390, termsY + 20, 150, 48).stroke('#CBD5E1');
                doc
                    .fillColor('#94A3B8')
                    .fontSize(8)
                    .font(fontRegular)
                    .text('Sign Here', 390, termsY + 38, { align: 'center', width: 150 });
            }
            doc
                .fillColor(primaryColor)
                .font(fontBold)
                .fontSize(8.5)
                .text('Authorized Signatory', 390, termsY + 75, {
                align: 'center',
                width: 150,
            });
            doc.end();
        });
    }
};
exports.InvoicesService = InvoicesService;
exports.InvoicesService = InvoicesService = __decorate([
    (0, common_1.Injectable)(),
    __metadata("design:paramtypes", [prisma_service_1.PrismaService,
        trips_service_1.TripsService])
], InvoicesService);
function numberToWords(num) {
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
    if (num === 0)
        return 'zero';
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
    const convertTens = (n) => {
        if (n < 20)
            return a[n];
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
        if (str !== '')
            str += 'and ';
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
//# sourceMappingURL=invoices.service.js.map