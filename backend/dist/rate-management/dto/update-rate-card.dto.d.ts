import { RatePackageDto } from './rate-package.dto';
export declare class UpdateRateCardDto {
    customerId?: string;
    clientType?: string;
    vehicleCategoryId?: string;
    halfDayRate?: number;
    fullDayRate?: number;
    includedKm?: number;
    extraKmRate?: number;
    extraHourRate?: number;
    minKmPerDay?: number;
    outstationRatePerKm?: number;
    driverAllowance?: number;
    nightCharge?: number;
    nightStartTime?: string;
    nightEndTime?: string;
    minHr?: number;
    minKm?: number;
    fullHr?: number;
    fullKm?: number;
    outstationNightCharge?: number;
    customPackages?: RatePackageDto[];
}
