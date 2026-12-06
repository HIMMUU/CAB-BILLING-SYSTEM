"use strict";
var __decorate = (this && this.__decorate) || function (decorators, target, key, desc) {
    var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
    if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
    else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
    return c > 3 && r && Object.defineProperty(target, key, r), r;
};
var __metadata = (this && this.__metadata) || function (k, v) {
    if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(k, v);
};
var TripsService_1;
Object.defineProperty(exports, "__esModule", { value: true });
exports.TripsService = void 0;
const common_1 = require("@nestjs/common");
const prisma_service_1 = require("../prisma/prisma.service");
const client_1 = require("@prisma/client");
const isJsonRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const getSelectedCustomPackage = (packageValues, pricingSnapshot) => {
    if (!Array.isArray(packageValues) || !isJsonRecord(pricingSnapshot)) {
        return null;
    }
    const packageId = pricingSnapshot.customPackageId;
    if (typeof packageId !== 'string')
        return null;
    const value = packageValues.find((item) => isJsonRecord(item) &&
        item.id === packageId &&
        typeof item.includedKm === 'number' &&
        typeof item.includedHours === 'number' &&
        typeof item.rate === 'number');
    if (!isJsonRecord(value))
        return null;
    const { id, includedKm, includedHours, rate } = value;
    if (typeof id !== 'string' ||
        typeof includedKm !== 'number' ||
        includedKm <= 0 ||
        typeof includedHours !== 'number' ||
        includedHours <= 0 ||
        typeof rate !== 'number' ||
        rate <= 0) {
        return null;
    }
    return {
        id,
        includedKm,
        includedHours,
        rate,
    };
};
let TripsService = TripsService_1 = class TripsService {
    constructor(prisma) {
        this.prisma = prisma;
        this.logger = new common_1.Logger(TripsService_1.name);
    }
    async resolveRateCard(slip) {
        const booking = slip.booking;
        const customer = booking?.customer;
        if (!booking || !customer) {
            throw new common_1.BadRequestException('A valid booking and customer are required before closing this duty slip.');
        }
        const mappedClientType = customer.type === 'INDIVIDUAL'
            ? 'Individual'
            : /travel|holiday|resort|tour/i.test(customer.companyName || '')
                ? 'Travel Company'
                : 'Company';
        const modelFirstWord = slip.vehicle?.model.split(' ')[0];
        const categoryNames = [
            slip.carGroup,
            slip.vehicle?.vehicleType,
            booking.vehicleTypeRequired,
            slip.vehicle?.model,
            modelFirstWord,
        ].filter((name) => !!name?.trim());
        let category = null;
        for (const name of categoryNames) {
            category = await this.prisma.vehicleCategory.findFirst({
                where: { name: { equals: name.trim(), mode: 'insensitive' } },
                select: { id: true },
            });
            if (category)
                break;
        }
        if (!category) {
            throw new common_1.BadRequestException('No vehicle category matches this duty slip. Select a vehicle category before closing.');
        }
        const matchingRateCardWhere = {
            tenantId: slip.tenantId,
            vehicleCategoryId: category.id,
        };
        const customerRateCardScope = [
            { customerId: customer.id },
            { customerId: null, clientType: mappedClientType },
        ];
        const selectedRateCard = slip.rateCardId
            ? await this.prisma.rateCard.findFirst({
                where: {
                    id: slip.rateCardId,
                    ...matchingRateCardWhere,
                    OR: customerRateCardScope,
                },
            })
            : null;
        const customerRateCard = selectedRateCard ||
            (await this.prisma.rateCard.findFirst({
                where: {
                    ...matchingRateCardWhere,
                    customerId: customer.id,
                },
                orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
            }));
        const rateCard = customerRateCard ||
            (await this.prisma.rateCard.findFirst({
                where: {
                    ...matchingRateCardWhere,
                    customerId: null,
                    clientType: mappedClientType,
                },
                orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
            }));
        if (!rateCard) {
            throw new common_1.BadRequestException('No rate card is available for this booking and vehicle category.');
        }
        return { rateCard, vehicleCategoryId: category.id };
    }
    async calculateTripCharges(dutySlipId, endKm, overrideStartDateTime, overrideEndDateTime) {
        const slip = await this.prisma.dutySlip.findUnique({
            where: { id: dutySlipId },
            include: {
                booking: { include: { customer: true } },
                vehicle: true,
            },
        });
        if (!slip) {
            throw new common_1.NotFoundException('Duty slip not found');
        }
        const startKm = Number(slip.startKm);
        if (!Number.isFinite(startKm) || startKm < 0) {
            throw new common_1.BadRequestException('The duty slip has an invalid starting odometer reading.');
        }
        if (!Number.isFinite(endKm) || endKm < 0) {
            throw new common_1.BadRequestException('End KM must be a finite number greater than or equal to zero.');
        }
        const totalDistance = endKm - startKm;
        if (totalDistance < 0) {
            throw new common_1.BadRequestException('End KM cannot be less than Start KM');
        }
        const startDateTime = overrideStartDateTime || slip.startDateTime;
        const endDateTime = overrideEndDateTime || slip.endDateTime;
        if ((startDateTime && Number.isNaN(new Date(startDateTime).getTime())) ||
            (endDateTime && Number.isNaN(new Date(endDateTime).getTime()))) {
            throw new common_1.BadRequestException('Trip start and end date-times must be valid dates.');
        }
        if (startDateTime &&
            endDateTime &&
            new Date(endDateTime) < new Date(startDateTime)) {
            throw new common_1.BadRequestException('End Date & Time cannot be before Start Date & Time');
        }
        let calculatedHours = 0;
        let calculatedDays = 1;
        let extraHours = 0;
        if (startDateTime && endDateTime) {
            const diffMs = new Date(endDateTime).getTime() - new Date(startDateTime).getTime();
            calculatedHours = Number((diffMs / (1000 * 60 * 60)).toFixed(2));
            const getIstDateString = (dt) => {
                const d = new Date(dt);
                return isNaN(d.getTime())
                    ? ''
                    : d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
            };
            const startStr = getIstDateString(startDateTime);
            const endStr = getIstDateString(endDateTime);
            const startD = new Date(startStr);
            const endD = new Date(endStr);
            const diffDaysMs = endD.getTime() - startD.getTime();
            calculatedDays = Math.max(1, Math.round(diffDaysMs / (1000 * 60 * 60 * 24)) + 1);
        }
        const { rateCard, vehicleCategoryId } = await this.resolveRateCard(slip);
        const selectedCustomPackage = getSelectedCustomPackage(rateCard.customPackages, slip.pricingSnapshot);
        if (slip.billingMode === 'C' &&
            Array.isArray(rateCard.customPackages) &&
            rateCard.customPackages.length > 0 &&
            !selectedCustomPackage) {
            throw new common_1.BadRequestException('Select a valid custom package from the current rate card before closing this trip.');
        }
        let baseFare = 0;
        let baseKm = 0;
        let extraKmRate = Number(rateCard.extraKmRate);
        const extraHourRate = Number(rateCard.extraHourRate);
        let driverAllowanceAmount = Number(rateCard.driverAllowance);
        let nightChargesAmount = 0;
        if (slip.booking.tripType === client_1.TripType.OUTSTATION) {
            const minKm = Number(rateCard.minKmPerDay);
            const ratePerKm = Number(rateCard.outstationRatePerKm);
            baseKm = calculatedDays * minKm;
            baseFare = baseKm * ratePerKm;
            extraKmRate = ratePerKm;
            driverAllowanceAmount = calculatedDays * driverAllowanceAmount;
        }
        else {
            nightChargesAmount = Number(rateCard.nightCharge);
            const packageHr = selectedCustomPackage?.includedHours ??
                (Number(rateCard.fullHr) || Number(rateCard.minHr));
            const packageKm = selectedCustomPackage?.includedKm ??
                (Number(rateCard.fullKm) ||
                    Number(rateCard.minKm) ||
                    Number(rateCard.includedKm));
            const packageFare = selectedCustomPackage?.rate ??
                (Number(rateCard.fullDayRate) || Number(rateCard.halfDayRate));
            baseFare = packageFare;
            baseKm = packageKm;
            if (calculatedHours > packageHr) {
                extraHours = calculatedHours - packageHr;
            }
        }
        let extraKmCharged = 0;
        if (totalDistance > baseKm) {
            const extraKm = totalDistance - baseKm;
            extraKmCharged = extraKm * extraKmRate;
        }
        const extraHoursCharged = extraHours * extraHourRate;
        const toll = Number(slip.toll);
        const parking = Number(slip.parking);
        const stateTax = Number(slip.stateTax);
        const mcd = Number(slip.mcd);
        const driverAllowance = slip.driverAllowance !== null && slip.driverAllowance !== undefined
            ? Number(slip.driverAllowance)
            : driverAllowanceAmount;
        const nightCharges = slip.booking.tripType !== client_1.TripType.OUTSTATION &&
            slip.nightCharges !== null &&
            slip.nightCharges !== undefined
            ? Number(slip.nightCharges)
            : nightChargesAmount;
        const extraCharges = Number(slip.extraCharges);
        const totalAmount = baseFare +
            extraKmCharged +
            extraHoursCharged +
            toll +
            parking +
            stateTax +
            mcd +
            driverAllowance +
            nightCharges +
            extraCharges;
        return {
            baseFareCharged: baseFare,
            extraKmCharged,
            extraHoursCharged,
            toll,
            parking,
            stateTax,
            mcd,
            driverAllowance,
            nightCharges,
            extraCharges,
            totalDistance,
            totalAmount,
            totalHours: calculatedHours,
            totalDays: calculatedDays,
            rateCardId: rateCard.id,
            rateCardUpdatedAt: rateCard.updatedAt,
            vehicleCategoryId,
            bookingCustomerId: slip.booking.customerId,
            bookingTripType: slip.booking.tripType,
            bookingUpdatedAt: slip.booking.updatedAt,
            customerUpdatedAt: slip.booking.customer.updatedAt,
        };
    }
    async recalculateInvoice(invoiceId, tx) {
        const invoice = await tx.invoice.findUnique({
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
            return;
        let baseFare = 0;
        let extraKm = 0;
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
            extraKm += Number(trip.extraKmCharged || 0);
            toll += Number(trip.toll || 0);
            parking += Number(trip.parking || 0);
            stateTax += Number(trip.stateTaxCharged || 0);
            mcd += Number(trip.mcdCharged || 0);
            nightCharges += Number(trip.nightChargesCharged || 0);
            miscCharges +=
                Number(trip.extraHoursCharged || 0) +
                    Number(trip.driverAllowance || 0) +
                    Number(trip.miscChargesCharged || trip.extraCharges || 0);
        }
        const subtotal = baseFare +
            extraKm +
            toll +
            parking +
            stateTax +
            mcd +
            nightCharges +
            miscCharges;
        const gstTaxableAmount = Math.max(0, subtotal - (toll + parking + mcd + stateTax));
        const cgstRate = Number(invoice.cgstRate || 0);
        const sgstRate = Number(invoice.sgstRate || 0);
        const igstRate = Number(invoice.igstRate || 0);
        const cgstAmount = (gstTaxableAmount * cgstRate) / 100;
        const sgstAmount = (gstTaxableAmount * sgstRate) / 100;
        const igstAmount = (gstTaxableAmount * igstRate) / 100;
        const totalTax = cgstAmount + sgstAmount + igstAmount;
        const isRcm = !!invoice.isRcm;
        const totalAmount = isRcm ? subtotal : subtotal + totalTax;
        const dueAmount = Math.max(0, totalAmount - Number(invoice.paidAmount || 0));
        await tx.invoice.update({
            where: { id: invoiceId },
            data: {
                baseFare,
                extraKmCharges: extraKm,
                toll,
                parking,
                nightCharges,
                miscCharges,
                stateTax,
                mcd,
                subtotal,
                cgstAmount,
                sgstAmount,
                igstAmount,
                totalTax,
                totalAmount,
                dueAmount,
            },
        });
    }
    async closeTrip(dto) {
        try {
            if (!dto.dutySlipId) {
                throw new common_1.BadRequestException('Duty Slip ID is required to close a trip');
            }
            const slip = await this.prisma.dutySlip.findUnique({
                where: { id: dto.dutySlipId },
                include: {
                    booking: { include: { customer: true } },
                },
            });
            if (!slip) {
                throw new common_1.NotFoundException('Duty slip not found');
            }
            if (!slip.bookingId || !slip.booking) {
                throw new common_1.BadRequestException('A valid booking is required before this duty slip can be closed.');
            }
            if (slip.booking.status !== client_1.BookingStatus.ASSIGNED &&
                slip.booking.status !== client_1.BookingStatus.COMPLETED) {
                throw new common_1.BadRequestException('Only a duty slip linked to an assigned booking can be closed.');
            }
            const startDateTime = dto.startDateTime
                ? new Date(dto.startDateTime)
                : slip.startDateTime
                    ? new Date(slip.startDateTime)
                    : slip.reportingTime
                        ? new Date(slip.reportingTime)
                        : undefined;
            const endDateTime = dto.endDateTime
                ? new Date(dto.endDateTime)
                : slip.endDateTime
                    ? new Date(slip.endDateTime)
                    : undefined;
            const calculations = await this.calculateTripCharges(dto.dutySlipId, dto.endKm, startDateTime, endDateTime);
            const baseFareCharged = dto.baseFareCharged ?? calculations.baseFareCharged;
            const extraKmCharged = dto.extraKmCharged ?? calculations.extraKmCharged;
            const extraHoursCharged = dto.extraHoursCharged ?? calculations.extraHoursCharged;
            const toll = dto.toll ?? calculations.toll;
            const parking = dto.parking ?? calculations.parking;
            const stateTax = dto.stateTax ?? calculations.stateTax;
            const mcd = dto.mcd ?? calculations.mcd;
            const driverAllowance = dto.driverAllowance ?? calculations.driverAllowance;
            const nightChargesCharged = slip.booking.tripType === client_1.TripType.OUTSTATION
                ? 0
                : (dto.nightCharges ?? calculations.nightCharges);
            const miscChargesCharged = dto.extraCharges ?? calculations.extraCharges;
            const calculatedTotalAmount = Number(baseFareCharged) +
                Number(extraKmCharged) +
                Number(extraHoursCharged) +
                Number(toll) +
                Number(parking) +
                Number(stateTax) +
                Number(mcd) +
                Number(driverAllowance) +
                Number(nightChargesCharged) +
                Number(miscChargesCharged);
            const totalAmount = slip.booking.tripType === client_1.TripType.OUTSTATION
                ? calculatedTotalAmount
                : (dto.totalAmount ?? calculatedTotalAmount);
            const existingTrip = await this.prisma.trip.findUnique({
                where: { dutySlipId: dto.dutySlipId },
                include: {
                    invoiceItems: true,
                },
            });
            return this.prisma.$transaction(async (tx) => {
                const currentBooking = await tx.booking.findFirst({
                    where: {
                        id: slip.bookingId,
                        tenantId: slip.tenantId,
                        customerId: calculations.bookingCustomerId,
                        tripType: calculations.bookingTripType,
                        updatedAt: calculations.bookingUpdatedAt,
                        status: {
                            in: [client_1.BookingStatus.ASSIGNED, client_1.BookingStatus.COMPLETED],
                        },
                    },
                    include: { customer: true },
                });
                if (!currentBooking) {
                    throw new common_1.BadRequestException('The booking changed or is no longer assigned. Reload the duty slip and try again.');
                }
                if (currentBooking.customer.updatedAt.getTime() !==
                    calculations.customerUpdatedAt.getTime()) {
                    throw new common_1.BadRequestException('The customer changed while closing the trip. Reload the duty slip and try again.');
                }
                const currentRateCard = await tx.rateCard.findFirst({
                    where: {
                        id: calculations.rateCardId,
                        tenantId: slip.tenantId,
                        vehicleCategoryId: calculations.vehicleCategoryId,
                    },
                });
                if (!currentRateCard ||
                    currentRateCard.updatedAt.getTime() !==
                        calculations.rateCardUpdatedAt.getTime()) {
                    throw new common_1.BadRequestException('The selected rate card changed while closing the trip. Reload the duty slip and try again.');
                }
                let trip;
                if (existingTrip) {
                    trip = await tx.trip.update({
                        where: { id: existingTrip.id },
                        data: {
                            endKm: dto.endKm,
                            totalKm: calculations.totalDistance,
                            toll,
                            parking,
                            driverAllowance,
                            extraCharges: miscChargesCharged,
                            baseFareCharged,
                            extraKmCharged,
                            extraHoursCharged,
                            nightChargesCharged,
                            miscChargesCharged,
                            totalAmount,
                            startDateTime,
                            endDateTime,
                            totalHours: calculations.totalHours,
                            totalDays: calculations.totalDays,
                            stateTaxCharged: stateTax,
                            mcdCharged: mcd,
                        },
                    });
                }
                else {
                    trip = await tx.trip.create({
                        data: {
                            tenantId: slip.tenantId,
                            dutySlipId: dto.dutySlipId,
                            bookingId: slip.bookingId,
                            startKm: slip.startKm,
                            endKm: dto.endKm,
                            totalKm: calculations.totalDistance,
                            toll,
                            parking,
                            driverAllowance,
                            extraCharges: miscChargesCharged,
                            baseFareCharged,
                            extraKmCharged,
                            extraHoursCharged,
                            nightChargesCharged,
                            miscChargesCharged,
                            totalAmount,
                            startDateTime,
                            endDateTime,
                            totalHours: calculations.totalHours,
                            totalDays: calculations.totalDays,
                            stateTaxCharged: stateTax,
                            mcdCharged: mcd,
                        },
                    });
                }
                await tx.dutySlip.update({
                    where: { id: dto.dutySlipId },
                    data: {
                        status: client_1.DutySlipStatus.CLOSED,
                        rateCardId: calculations.rateCardId,
                        endKm: dto.endKm,
                        toll,
                        parking,
                        driverAllowance,
                        nightCharges: nightChargesCharged,
                        extraCharges: miscChargesCharged,
                        startDateTime,
                        endDateTime,
                        stateTax,
                        mcd,
                    },
                });
                await tx.booking.update({
                    where: { id: slip.bookingId },
                    data: { status: client_1.BookingStatus.COMPLETED },
                });
                await tx.driver.update({
                    where: { id: slip.driverId },
                    data: { status: client_1.DriverStatus.AVAILABLE },
                });
                await tx.vehicle.update({
                    where: { id: slip.vehicleId },
                    data: { status: client_1.VehicleStatus.AVAILABLE },
                });
                if (existingTrip && existingTrip.invoiceItems.length > 0) {
                    for (const item of existingTrip.invoiceItems) {
                        await this.recalculateInvoice(item.invoiceId, tx);
                    }
                }
                return trip;
            });
        }
        catch (err) {
            const details = err instanceof Error ? err.message : String(err);
            if (err instanceof common_1.BadRequestException ||
                err instanceof common_1.NotFoundException) {
                this.logger.warn(`Trip close rejected for duty slip ${dto.dutySlipId}: ${details}`);
            }
            else {
                this.logger.error(`Trip close failed for duty slip ${dto.dutySlipId}: ${details}`, err instanceof Error ? err.stack : undefined);
            }
            throw err;
        }
    }
    async findAll(query) {
        const page = Number(query.page) || 1;
        const limit = Number(query.limit) || 10;
        const skip = (page - 1) * limit;
        const [total, data] = await Promise.all([
            this.prisma.trip.count(),
            this.prisma.trip.findMany({
                skip,
                take: limit,
                orderBy: { createdAt: 'desc' },
                include: {
                    booking: { include: { customer: true } },
                    dutySlip: {
                        include: { driver: true, vehicle: true },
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
};
exports.TripsService = TripsService;
exports.TripsService = TripsService = TripsService_1 = __decorate([
    (0, common_1.Injectable)(),
    __metadata("design:paramtypes", [prisma_service_1.PrismaService])
], TripsService);
//# sourceMappingURL=trips.service.js.map