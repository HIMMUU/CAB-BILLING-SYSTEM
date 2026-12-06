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
var __param = (this && this.__param) || function (paramIndex, decorator) {
    return function (target, key) { decorator(target, key, paramIndex); }
};
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.DutySlipsService = void 0;
const common_1 = require("@nestjs/common");
const path = __importStar(require("path"));
const prisma_service_1 = require("../prisma/prisma.service");
const tenant_context_service_1 = require("../common/context/tenant-context.service");
const client_1 = require("@prisma/client");
const pdfkit_1 = __importDefault(require("pdfkit"));
let DutySlipsService = class DutySlipsService {
    constructor(prisma, tenantContext) {
        this.prisma = prisma;
        this.tenantContext = tenantContext;
    }
    async create(dto) {
        const bookingId = dto.bookingId;
        const employeeId = dto.employeeId;
        if (!bookingId) {
            let customer = dto.customerId && dto.customerId !== 'MANUAL'
                ? await this.prisma.customer.findUnique({
                    where: { id: dto.customerId },
                })
                : null;
            const tenantId = customer?.tenantId ||
                this.tenantContext?.getTenantId() ||
                (await this.prisma.tenant.findFirst())?.id;
            if (!tenantId)
                throw new common_1.NotFoundException('Tenant not found');
            if (!customer) {
                const cName = dto.manualCustomerName?.trim() || 'Direct Customer';
                let existing = await this.prisma.customer.findFirst({
                    where: { tenantId, name: cName },
                });
                if (!existing) {
                    const defaultCustPhone = '0000-' +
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
                    }
                    catch (err) {
                        if (err.code === 'P2002') {
                            existing = await this.prisma.customer.findFirst({
                                where: { tenantId, name: cName },
                            });
                            if (!existing) {
                                existing = await this.prisma.customer.findFirst({
                                    where: { tenantId },
                                });
                            }
                        }
                        else {
                            throw err;
                        }
                    }
                }
                customer = existing;
            }
            if (!customer) {
                throw new common_1.BadRequestException('Unable to resolve or create customer');
            }
            let driver = dto.driverId && dto.driverId !== 'MANUAL'
                ? await this.prisma.driver.findUnique({ where: { id: dto.driverId } })
                : null;
            if (!driver) {
                const dName = dto.manualDriverName?.trim() || 'External Driver';
                const cleanPhone = dto.manualDriverPhone?.trim();
                let existing = null;
                if (cleanPhone) {
                    existing = await this.prisma.driver.findFirst({
                        where: { tenantId, mobile: cleanPhone },
                    });
                }
                if (!existing && dName && dName !== 'External Driver') {
                    existing = await this.prisma.driver.findFirst({
                        where: { tenantId, name: dName },
                    });
                }
                if (!existing) {
                    const defaultExpiry = new Date();
                    defaultExpiry.setFullYear(defaultExpiry.getFullYear() + 5);
                    const dPhone = cleanPhone ||
                        ('EXT-' +
                            Date.now().toString().slice(-8) +
                            Math.floor(100 + Math.random() * 900)).slice(0, 20);
                    const licNum = ('EXT-' +
                        Date.now().toString().slice(-8) +
                        Math.floor(100 + Math.random() * 900)).slice(0, 50);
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
                    }
                    catch (err) {
                        if (err.code === 'P2002') {
                            if (cleanPhone) {
                                existing = await this.prisma.driver.findFirst({
                                    where: { tenantId, mobile: cleanPhone },
                                });
                            }
                            if (!existing) {
                                const retryPhone = ('EXT-' +
                                    Date.now().toString().slice(-8) +
                                    Math.floor(1000 + Math.random() * 9000)).slice(0, 20);
                                const retryLic = ('EXT-' +
                                    Date.now().toString().slice(-8) +
                                    Math.floor(1000 + Math.random() * 9000)).slice(0, 50);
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
                        }
                        else {
                            throw err;
                        }
                    }
                }
                driver = existing;
            }
            if (!driver) {
                throw new common_1.BadRequestException('Unable to resolve or create driver');
            }
            let vehicle = dto.vehicleId && dto.vehicleId !== 'MANUAL'
                ? await this.prisma.vehicle.findUnique({
                    where: { id: dto.vehicleId },
                })
                : null;
            if (!vehicle) {
                const vNum = dto.manualVehicleNumber?.trim().toUpperCase() ||
                    ('EXT-CAB-' +
                        Date.now().toString().slice(-6) +
                        Math.floor(100 + Math.random() * 900)).slice(0, 50);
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
                    }
                    catch (err) {
                        if (err.code === 'P2002') {
                            existing = await this.prisma.vehicle.findFirst({
                                where: { tenantId, vehicleNumber: vNum },
                            });
                            if (!existing) {
                                const fallbackVNum = ('EXT-' +
                                    Date.now().toString().slice(-6) +
                                    Math.floor(100 + Math.random() * 900)).slice(0, 50);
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
                        }
                        else {
                            throw err;
                        }
                    }
                }
                vehicle = existing;
            }
            if (!vehicle) {
                throw new common_1.BadRequestException('Unable to resolve or create vehicle');
            }
            const tenant = await this.prisma.tenant.findUnique({
                where: { id: tenantId },
            });
            const bkPrefix = tenant?.bookingPrefix !== undefined ? tenant.bookingPrefix : 'BK-2026-';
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
                }
                else {
                    currentBkVal++;
                }
            }
            const rTime = new Date(dto.reportingTime);
            const pickupTime = `${String(rTime.getHours()).padStart(2, '0')}:${String(rTime.getMinutes()).padStart(2, '0')}`;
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
                        tripType: dto.tripType || 'LOCAL',
                        vehicleTypeRequired: vehicle.vehicleType,
                        status: client_1.BookingStatus.ASSIGNED,
                        employeeId: dto.employeeId,
                        guestName: dto.guestName || dto.manualCustomerName,
                        guestSalutation: dto.guestSalutation,
                        bookingBy: dto.bookingBy,
                        remarks: dto.remarks,
                    },
                });
                const newAssignment = await tx.assignment.create({
                    data: {
                        tenantId,
                        bookingId: newBooking.id,
                        driverId: driver.id,
                        vehicleId: vehicle.id,
                        status: 'ACTIVE',
                    },
                });
                await tx.driver.update({
                    where: { id: driver.id },
                    data: { status: 'ON_TRIP' },
                });
                await tx.vehicle.update({
                    where: { id: vehicle.id },
                    data: { status: 'ON_TRIP' },
                });
                const dsPrefix = tenant?.dutySlipPrefix !== undefined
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
                    }
                    else {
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
                        status: client_1.DutySlipStatus.DRAFT,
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
                    },
                });
                return newSlip;
            });
            return this.prisma.dutySlip.findUnique({
                where: { id: result.id },
                include: {
                    booking: { include: { customer: true } },
                    driver: true,
                    vehicle: true,
                },
            });
        }
        const booking = await this.prisma.booking.findUnique({
            where: { id: bookingId },
        });
        if (!booking) {
            throw new common_1.NotFoundException('Booking not found');
        }
        if (booking.status !== client_1.BookingStatus.ASSIGNED) {
            throw new common_1.BadRequestException('A duty slip can only be created for an ASSIGNED booking. Please assign resources first.');
        }
        const existingSlip = await this.prisma.dutySlip.findUnique({
            where: { bookingId },
        });
        if (existingSlip) {
            throw new common_1.ConflictException('A duty slip has already been generated for this booking');
        }
        const assignment = await this.prisma.assignment.findFirst({
            where: {
                bookingId,
                status: 'ACTIVE',
            },
            include: { vehicle: true },
        });
        if (!assignment) {
            throw new common_1.BadRequestException('No active resource assignment found for this booking.');
        }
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
                    if (resolvedExtraKmRate === undefined)
                        resolvedExtraKmRate = Number(rc.extraKmRate);
                    if (resolvedExtraHourRate === undefined)
                        resolvedExtraHourRate = Number(rc.extraHourRate);
                    if (resolvedBaseFare === undefined)
                        resolvedBaseFare = Number(rc.fullDayRate || rc.halfDayRate);
                }
            }
        }
        const tenant = await this.prisma.tenant.findUnique({
            where: { id: booking.tenantId },
        });
        const dsPrefix = tenant?.dutySlipPrefix !== undefined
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
            }
            else {
                currentDsVal++;
            }
        }
        return this.prisma.dutySlip.create({
            data: {
                tenantId: booking.tenantId,
                dutySlipNumber,
                bookingId,
                driverId: assignment.driverId,
                vehicleId: assignment.vehicleId,
                reportingTime: new Date(dto.reportingTime),
                startKm: dto.startKm,
                status: client_1.DutySlipStatus.DRAFT,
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
            },
            include: {
                booking: { include: { customer: true } },
                driver: true,
                vehicle: true,
            },
        });
    }
    async findAll(query) {
        const page = Number(query.page) || 1;
        const limit = Number(query.limit) || 10;
        const skip = (page - 1) * limit;
        const where = {};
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
    async findOne(id) {
        const dutySlip = await this.prisma.dutySlip.findUnique({
            where: { id },
            include: {
                booking: { include: { customer: true } },
                driver: true,
                vehicle: true,
                trip: true,
            },
        });
        if (!dutySlip) {
            throw new common_1.NotFoundException('Duty slip not found');
        }
        return dutySlip;
    }
    async getVehicleLastKm(vehicleId) {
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
    async update(id, dto) {
        const slip = await this.findOne(id);
        const startKm = dto.startKm !== undefined ? dto.startKm : Number(slip.startKm);
        const endKm = dto.endKm !== undefined
            ? dto.endKm
            : slip.endKm
                ? Number(slip.endKm)
                : undefined;
        if (endKm !== undefined && endKm < startKm) {
            throw new common_1.BadRequestException('End KM cannot be less than Start KM');
        }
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
            throw new common_1.BadRequestException('End Date & Time cannot be before Start Date & Time');
        }
        let targetStatus = dto.status ?? slip.status;
        if (dto.endKm !== undefined && targetStatus === client_1.DutySlipStatus.DRAFT) {
            targetStatus = client_1.DutySlipStatus.FILLED;
        }
        const hasGuestUpdate = dto.guestName !== undefined || dto.guestSalutation !== undefined;
        const cleanGuestName = dto.guestName !== undefined
            ? (dto.guestName && dto.guestName.trim() ? dto.guestName.trim() : null)
            : undefined;
        const cleanGuestSalutation = hasGuestUpdate
            ? (cleanGuestName ? (dto.guestSalutation && dto.guestSalutation.trim() ? dto.guestSalutation.trim() : null) : null)
            : undefined;
        if (hasGuestUpdate ||
            dto.bookingBy !== undefined ||
            dto.remarks !== undefined ||
            dto.pickupLocation !== undefined ||
            dto.dropLocation !== undefined ||
            dto.tripType !== undefined) {
            await this.prisma.booking.update({
                where: { id: slip.bookingId },
                data: {
                    guestName: cleanGuestName,
                    guestSalutation: cleanGuestSalutation,
                    bookingBy: dto.bookingBy,
                    pickupLocation: dto.pickupLocation !== undefined ? dto.pickupLocation : undefined,
                    dropLocation: dto.dropLocation !== undefined ? dto.dropLocation : undefined,
                    tripType: dto.tripType !== undefined ? dto.tripType : undefined,
                    remarks: dto.remarks,
                },
            });
        }
        return this.prisma.dutySlip.update({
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
            include: {
                booking: { include: { customer: true } },
                driver: true,
                vehicle: true,
            },
        });
    }
    async remove(id) {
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
            throw new common_1.NotFoundException('Duty slip not found');
        }
        if (slip.trip &&
            slip.trip.invoiceItems &&
            slip.trip.invoiceItems.length > 0) {
            throw new common_1.BadRequestException('Cannot delete a duty slip that has already been billed on an invoice. Please remove it from the invoice first.');
        }
        return this.prisma.$transaction(async (tx) => {
            if (slip.trip) {
                await tx.trip.delete({
                    where: { id: slip.trip.id },
                });
            }
            if (slip.bookingId) {
                await tx.assignment.deleteMany({
                    where: { bookingId: slip.bookingId },
                });
            }
            const deletedSlip = await tx.dutySlip.delete({
                where: { id },
            });
            if (slip.bookingId) {
                await tx.booking.update({
                    where: { id: slip.bookingId },
                    data: { status: client_1.BookingStatus.PENDING },
                });
            }
            if (slip.driverId) {
                const activeDriverAssignments = await tx.assignment.count({
                    where: {
                        driverId: slip.driverId,
                        status: client_1.AssignmentStatus.ACTIVE,
                    },
                });
                if (activeDriverAssignments === 0) {
                    await tx.driver.update({
                        where: { id: slip.driverId },
                        data: { status: client_1.DriverStatus.AVAILABLE },
                    });
                }
            }
            if (slip.vehicleId) {
                const activeVehicleAssignments = await tx.assignment.count({
                    where: {
                        vehicleId: slip.vehicleId,
                        status: client_1.AssignmentStatus.ACTIVE,
                    },
                });
                if (activeVehicleAssignments === 0) {
                    await tx.vehicle.update({
                        where: { id: slip.vehicleId },
                        data: { status: client_1.VehicleStatus.AVAILABLE },
                    });
                }
            }
            return deletedSlip;
        });
    }
    async generatePdf(id) {
        const slip = await this.findOne(id);
        const tenant = await this.prisma.tenant.findUnique({
            where: { id: slip.tenantId },
        });
        const companyName = tenant?.name || 'TRAVEL DREAM';
        const slipTitle = tenant?.dutySlipTitle || 'TRIP OPERATIONAL DUTY SLIP';
        const primaryColor = tenant?.pdfColorPrimary || '#1E3A8A';
        const isRefined = tenant?.pdfTheme === 'REFINED';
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
        })();
        const signatureBuffer = await (async () => {
            const sigUrl = tenant?.digitalSignatureUrl;
            if (!sigUrl)
                return null;
            if (sigUrl.startsWith('data:image/')) {
                try {
                    const base64Data = sigUrl.split(',')[1];
                    if (base64Data) {
                        return Buffer.from(base64Data, 'base64');
                    }
                }
                catch (e) {
                    console.warn('Failed to parse base64 digital signature:', e.message);
                }
            }
            if (sigUrl.startsWith('http://') || sigUrl.startsWith('https://')) {
                try {
                    const res = await fetch(sigUrl, {
                        signal: AbortSignal.timeout(2500),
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
        })();
        return new Promise((resolve, reject) => {
            const doc = new pdfkit_1.default({ margin: 50, size: 'A4' });
            const chunks = [];
            doc.on('data', (chunk) => chunks.push(chunk));
            doc.on('end', () => resolve(Buffer.concat(chunks)));
            doc.on('error', (err) => reject(err));
            const titleStr = slipTitle.toUpperCase();
            const hasLogo = logoBuffer && !tenant?.hideLogoOnPdf;
            if (hasLogo) {
                try {
                    doc.image(logoBuffer, 50, 10, {
                        width: 130,
                        height: 65,
                        fit: [130, 65],
                    });
                }
                catch (e) {
                    console.warn('Failed to draw logo on duty slip:', e);
                }
            }
            const textStartX = hasLogo ? 190 : 50;
            const textWidth = hasLogo ? 355 : 495;
            const companyNameColor = tenant?.pdfColorCompanyName || primaryColor;
            doc
                .fillColor(companyNameColor)
                .fontSize(22)
                .font(fontBold)
                .text(companyName.toUpperCase(), textStartX, 15, {
                width: textWidth,
                align: 'left',
            });
            doc
                .fillColor('#334155')
                .fontSize(11.5)
                .font(fontBold)
                .text(titleStr, textStartX, 40, {
                width: textWidth,
                align: 'left',
            });
            let currentHeaderY = 55;
            const addressStr = tenant?.companyAddress || '';
            if (addressStr) {
                doc.fontSize(8.5).font(fontRegular);
                const addrHeight = doc.heightOfString(addressStr, { width: textWidth });
                doc.fillColor('#475569').text(addressStr, textStartX, currentHeaderY, {
                    width: textWidth,
                    align: 'left',
                });
                currentHeaderY += addrHeight + 3;
            }
            const helplineStr = tenant?.companyPhone
                ? `Helpline / Contact: ${tenant.companyPhone}${tenant?.companyEmail ? ` | Email: ${tenant.companyEmail}` : ''}`
                : tenant?.companyEmail
                    ? `Email: ${tenant.companyEmail}`
                    : '';
            if (helplineStr) {
                doc
                    .fillColor(primaryColor)
                    .fontSize(8.5)
                    .font(fontBold)
                    .text(helplineStr, textStartX, currentHeaderY, {
                    width: textWidth,
                    align: 'left',
                });
                currentHeaderY += 12;
            }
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
                doc.lineWidth(1);
            }
            else {
                doc
                    .moveTo(50, lineY)
                    .lineTo(545, lineY)
                    .lineWidth(0.5)
                    .stroke('#CBD5E1');
            }
            doc.fillColor('#0F172A').fontSize(10);
            const tableStartY = lineY + 8;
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
            doc.font(fontBold).text('Duty Slip No:', 60, tableStartY + 8);
            doc.font(fontRegular).text(slip.dutySlipNumber, 150, tableStartY + 8);
            const bookingCode = slip.booking?.bookingNumber || 'DIRECT-DS';
            doc.font(fontBold).text('Booking Code:', 307, tableStartY + 8);
            doc.font(fontRegular).text(bookingCode, 400, tableStartY + 8);
            doc.font(fontBold).text('Trip Date & Time:', 60, tableStartY + 33);
            const tripDateVal = slip.startDateTime || slip.reportingTime || slip.booking?.pickupDate;
            const repDate = new Date(tripDateVal).toLocaleDateString('en-GB');
            const repTime = new Date(tripDateVal).toLocaleTimeString('en-GB', {
                hour: '2-digit',
                minute: '2-digit',
                hour12: false,
            });
            doc
                .font(fontRegular)
                .text(`${repDate} ${repTime}`, 180, tableStartY + 33);
            doc.font(fontBold).text('Status:', 307, tableStartY + 33);
            const statusColor = slip.status === 'CLOSED'
                ? '#16A34A'
                : slip.status === 'FILLED'
                    ? '#2563EB'
                    : '#D97706';
            doc
                .font(fontBold)
                .fillColor(statusColor)
                .text(slip.status, 400, tableStartY + 33);
            doc.fillColor('#0F172A');
            const sec2TitleY = tableStartY + 60;
            const sec2BoxY = sec2TitleY + 15;
            doc
                .fontSize(12)
                .font(fontBold)
                .text('Customer & Route Details', 50, sec2TitleY);
            doc.rect(50, sec2BoxY, 495, 95).stroke('#E2E8F0');
            const custName = slip.booking?.customer?.name
                ? slip.booking.customer.name +
                    (slip.booking.customer.companyName &&
                        slip.booking.customer.companyName !== slip.booking.customer.name
                        ? ` (${slip.booking.customer.companyName})`
                        : '')
                : slip.manualCustomerName || 'Direct Customer';
            doc
                .fontSize(10)
                .font(fontBold)
                .text('Customer Name:', 60, sec2BoxY + 8);
            doc.font(fontRegular).text(custName, 150, sec2BoxY + 8, {
                width: 150,
                height: 14,
                lineBreak: false,
                ellipsis: true,
            });
            const rawGuest = (slip.guestName ||
                slip.booking?.guestName ||
                slip.manualGuestName ||
                '').trim();
            const guestSal = (slip.guestSalutation ||
                slip.booking?.guestSalutation ||
                '').trim();
            const guestDisplay = rawGuest
                ? (guestSal ? `${guestSal} ${rawGuest}` : rawGuest)
                : '---';
            doc.font(fontBold).text('Guest Name:', 307, sec2BoxY + 8);
            doc.font(fontRegular).text(guestDisplay, 375, sec2BoxY + 8, {
                width: 160,
                height: 14,
                lineBreak: false,
                ellipsis: true,
            });
            const dutyTypeVal = (slip.booking?.tripType || 'LOCAL').replace(/_/g, ' ');
            doc.font(fontBold).text('Duty Type:', 60, sec2BoxY + 23);
            doc.font(fontRegular).text(dutyTypeVal, 150, sec2BoxY + 23, {
                width: 100,
                height: 14,
                lineBreak: false,
                ellipsis: true,
            });
            const empId = slip.employeeId || slip.booking?.employeeId;
            doc.font(fontBold).text('Emp ID:', 260, sec2BoxY + 23);
            doc.font(fontRegular).text(empId || '---', 305, sec2BoxY + 23, {
                width: 60,
                height: 14,
                lineBreak: false,
                ellipsis: true,
            });
            const bookedBy = slip.booking?.bookingBy || 'Direct Walk-in';
            doc.font(fontBold).text('Booked By:', 370, sec2BoxY + 23);
            doc.font(fontRegular).text(bookedBy, 435, sec2BoxY + 23, {
                width: 100,
                height: 14,
                lineBreak: false,
                ellipsis: true,
            });
            const pickupLoc = slip.booking?.pickupLocation ||
                slip.manualPickupLocation ||
                '---';
            const dropLoc = slip.booking?.dropLocation || slip.manualDropLocation || '---';
            doc.font(fontBold).text('Pickup Address:', 60, sec2BoxY + 40);
            doc.font(fontRegular).text(pickupLoc, 150, sec2BoxY + 40, {
                width: 380,
                height: 14,
                lineBreak: false,
                ellipsis: true,
            });
            doc.font(fontBold).text('Drop Address:', 60, sec2BoxY + 57);
            doc.font(fontRegular).text(dropLoc, 150, sec2BoxY + 57, {
                width: 380,
                height: 14,
                lineBreak: false,
                ellipsis: true,
            });
            const sec3TitleY = sec2BoxY + 110;
            const sec3BoxY = sec3TitleY + 15;
            doc
                .fontSize(12)
                .font(fontBold)
                .text('Allocated Resources', 50, sec3TitleY);
            doc.rect(50, sec3BoxY, 495, 40).stroke('#E2E8F0');
            if (!isRefined) {
                doc
                    .moveTo(297, sec3BoxY)
                    .lineTo(297, sec3BoxY + 40)
                    .stroke('#E2E8F0');
            }
            doc
                .fontSize(10)
                .font(fontBold)
                .text('Driver Name:', 60, sec3BoxY + 12);
            doc.font(fontRegular).text(slip.driver.name, 150, sec3BoxY + 12, {
                width: 140,
                height: 14,
                lineBreak: false,
                ellipsis: true,
            });
            doc.font(fontBold).text('VEHICLE NUMBER:', 307, sec3BoxY + 7);
            doc
                .font(fontRegular)
                .text(slip.vehicle.vehicleNumber, 415, sec3BoxY + 7, {
                width: 120,
                height: 14,
                lineBreak: false,
                ellipsis: true,
            });
            doc.font(fontBold).text('CAR TYPE:', 307, sec3BoxY + 22);
            doc
                .font(fontRegular)
                .text(`${slip.vehicle.model} (${slip.vehicle.vehicleType})`, 380, sec3BoxY + 22, {
                width: 155,
                height: 14,
                lineBreak: false,
                ellipsis: true,
            });
            const sec4TitleY = sec3BoxY + 50;
            const sec4BoxY = sec4TitleY + 15;
            doc.fontSize(12).font(fontBold).text('Trip Details', 50, sec4TitleY);
            doc.rect(50, sec4BoxY, 495, 45).stroke('#E2E8F0');
            if (!isRefined) {
                doc
                    .moveTo(297, sec4BoxY)
                    .lineTo(297, sec4BoxY + 45)
                    .stroke('#E2E8F0');
            }
            const reqVehicleStr = slip.booking?.vehicleTypeRequired || slip.vehicle.vehicleType;
            doc
                .fontSize(9.5)
                .font(fontBold)
                .text('Req. Vehicle:', 60, sec4BoxY + 9);
            doc.font(fontRegular).text(reqVehicleStr, 150, sec4BoxY + 9, {
                width: 140,
                height: 14,
                lineBreak: false,
                ellipsis: true,
            });
            let driverRemarksVal = (slip.remarks ||
                slip.booking?.remarks ||
                '').trim();
            if (driverRemarksVal.startsWith('{')) {
                try {
                    const parsed = JSON.parse(driverRemarksVal);
                    driverRemarksVal = (parsed.userNotes || '').trim();
                }
                catch (e) { }
            }
            doc.font(fontBold).text('Driver Notes:', 307, sec4BoxY + 9);
            doc
                .font(fontRegular)
                .text(driverRemarksVal
                ? driverRemarksVal.slice(0, 25)
                : '____________________', 380, sec4BoxY + 9, {
                width: 155,
                height: 14,
                lineBreak: false,
                ellipsis: true,
            });
            doc.font(fontBold).text('Driver Remarks:', 60, sec4BoxY + 27);
            doc
                .font(fontRegular)
                .text(driverRemarksVal
                ? driverRemarksVal
                : '__________________________________________________________', 150, sec4BoxY + 27, {
                width: 380,
                height: 14,
                lineBreak: false,
                ellipsis: true,
            });
            const sec5TitleY = sec4BoxY + 55;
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
            doc.fontSize(8).font(fontBold);
            doc.text('START KM', 55, sec5BoxY + 10);
            doc.text('END KM', 170, sec5BoxY + 10);
            doc.text('START DATE & TIME', 285, sec5BoxY + 10);
            doc.text('END DATE & TIME', 400, sec5BoxY + 10);
            const hasStartKm = slip.startKm !== null && slip.startKm !== undefined;
            const startKmVal = hasStartKm
                ? Number(slip.startKm)
                : slip.trip?.startKm
                    ? Number(slip.trip.startKm)
                    : null;
            const startKmDisplay = startKmVal !== null ? `${startKmVal.toFixed(2)} KM` : '___________ KM';
            const endKmRaw = slip.endKm || slip.trip?.endKm;
            const hasEndKm = endKmRaw !== null && endKmRaw !== undefined && Number(endKmRaw) > 0;
            const endKmDisplay = hasEndKm
                ? `${Number(endKmRaw).toFixed(2)} KM`
                : '___________ KM';
            const sDateVal = slip.startDateTime || slip.reportingTime || slip.trip?.startDateTime;
            const sDateDisplay = sDateVal
                ? `${new Date(sDateVal).toLocaleDateString('en-GB')} ${new Date(sDateVal).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })}`
                : '___/___/___  ___:___';
            const eDateVal = slip.endDateTime || slip.trip?.endDateTime;
            const eDateDisplay = eDateVal
                ? `${new Date(eDateVal).toLocaleDateString('en-GB')} ${new Date(eDateVal).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })}`
                : '___/___/___  ___:___';
            doc.fontSize(8.5).font(fontBold);
            doc.text(startKmDisplay, 55, sec5BoxY + 45);
            doc.text(endKmDisplay, 170, sec5BoxY + 45);
            doc.text(sDateDisplay, 285, sec5BoxY + 45);
            doc.text(eDateDisplay, 400, sec5BoxY + 45);
            const sec6TitleY = sec5BoxY + 80;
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
            const isClosedOrFilled = slip.status !== 'DRAFT' || hasEndKm || !!slip.trip;
            doc.fontSize(9.5).font(fontBold);
            doc.text('Toll Charges:', 60, sec6BoxY + 10);
            doc
                .font(fontRegular)
                .text(!isClosedOrFilled
                ? 'INR ___________'
                : `INR ${Number(slip.toll || 0).toFixed(2)}`, 180, sec6BoxY + 10);
            doc.font(fontBold).text('Parking Charges:', 307, sec6BoxY + 10);
            doc
                .font(fontRegular)
                .text(!isClosedOrFilled
                ? 'INR ___________'
                : `INR ${Number(slip.parking || 0).toFixed(2)}`, 420, sec6BoxY + 10);
            doc.font(fontBold).text('State Tax:', 60, sec6BoxY + 40);
            doc
                .font(fontRegular)
                .text(!isClosedOrFilled
                ? 'INR ___________'
                : `INR ${Number(slip.stateTax || 0).toFixed(2)}`, 180, sec6BoxY + 40);
            doc.font(fontBold).text('MCD Toll:', 307, sec6BoxY + 40);
            doc
                .font(fontRegular)
                .text(!isClosedOrFilled
                ? 'INR ___________'
                : `INR ${Number(slip.mcd || 0).toFixed(2)}`, 420, sec6BoxY + 40);
            doc.font(fontBold).text('Night Allowance:', 60, sec6BoxY + 70);
            doc
                .font(fontRegular)
                .text(!isClosedOrFilled
                ? 'INR ___________'
                : `INR ${Number(slip.nightCharges || 0).toFixed(2)}`, 180, sec6BoxY + 70);
            doc.font(fontBold).text('Driver Allowance:', 307, sec6BoxY + 70);
            doc
                .font(fontRegular)
                .text(!isClosedOrFilled
                ? 'INR ___________'
                : `INR ${Number(slip.driverAllowance || 0).toFixed(2)}`, 420, sec6BoxY + 70);
            let extraChargesVal = Number(slip.extraCharges || 0);
            try {
                const remarksStr = (slip.remarks ||
                    slip.booking?.remarks ||
                    '').trim();
                if (remarksStr.startsWith('{')) {
                    const parsed = JSON.parse(remarksStr);
                    if (parsed.isFlexible) {
                        const customSum = Array.isArray(parsed.items)
                            ? parsed.items.reduce((s, i) => s + (Number(i.amount) || 0), 0)
                            : 0;
                        if (typeof parsed.miscCharges !== 'undefined') {
                            extraChargesVal = Number(parsed.miscCharges || 0);
                        }
                        else if (Math.abs(extraChargesVal - customSum) < 0.01) {
                            extraChargesVal = 0;
                        }
                    }
                }
            }
            catch (e) { }
            doc.font(fontBold).text('Extra / Misc Charges:', 60, sec6BoxY + 100);
            doc
                .font(fontRegular)
                .text(!isClosedOrFilled
                ? 'INR ___________'
                : `INR ${extraChargesVal.toFixed(2)}`, 180, sec6BoxY + 100);
            const totalTolls = Number(slip.toll || 0) +
                Number(slip.parking || 0) +
                Number(slip.stateTax || 0) +
                Number(slip.mcd || 0) +
                Number(slip.nightCharges || 0) +
                Number(slip.driverAllowance || 0) +
                extraChargesVal;
            doc.font(fontBold).text('Total Incidentals:', 307, sec6BoxY + 100);
            if (!isClosedOrFilled) {
                doc
                    .font(fontBold)
                    .fillColor(primaryColor)
                    .text('INR ___________', 420, sec6BoxY + 100);
            }
            else {
                doc
                    .font(fontBold)
                    .fillColor(primaryColor)
                    .text(`INR ${totalTolls.toFixed(2)}`, 420, sec6BoxY + 100);
            }
            doc.fillColor('#0F172A');
            const sigLineY = Math.min(sec6BoxY + 165, 715);
            doc.fontSize(8).font(fontBold);
            doc.text('DRIVER SIGNATURE', 60, sigLineY + 15);
            doc.text('CUSTOMER SIGNATURE', 225, sigLineY + 15);
            doc.text('DISPATCH AUTHORIZED', 390, sigLineY + 15);
            doc.font(fontRegular);
            doc.text('-------------------------', 60, sigLineY);
            doc.text('-------------------------', 225, sigLineY);
            if (signatureBuffer) {
                try {
                    doc.image(signatureBuffer, 385, sigLineY - 30, {
                        width: 110,
                        height: 28,
                        fit: [110, 28],
                    });
                }
                catch (e) {
                    doc.text('-------------------------', 390, sigLineY);
                }
            }
            else {
                doc.text('-------------------------', 390, sigLineY);
            }
            doc.end();
        });
    }
};
exports.DutySlipsService = DutySlipsService;
exports.DutySlipsService = DutySlipsService = __decorate([
    (0, common_1.Injectable)(),
    __param(1, (0, common_1.Optional)()),
    __metadata("design:paramtypes", [prisma_service_1.PrismaService,
        tenant_context_service_1.TenantContextService])
], DutySlipsService);
//# sourceMappingURL=duty-slips.service.js.map