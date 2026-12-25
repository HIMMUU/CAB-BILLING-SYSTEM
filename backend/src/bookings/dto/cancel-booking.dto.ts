import { IsBoolean, IsEnum, IsOptional, IsString, IsUUID } from 'class-validator';

export enum BookingDutySlipAction {
  OPEN_FOR_REBOOKING = 'OPEN_FOR_REBOOKING',
  MARK_BILLED_AND_CANCEL = 'MARK_BILLED_AND_CANCEL',
  MOVE_TO_INVOICE = 'MOVE_TO_INVOICE',
}

export class CancelBookingDto {
  @IsEnum(BookingDutySlipAction, {
    message:
      'dutySlipAction must be OPEN_FOR_REBOOKING, MARK_BILLED_AND_CANCEL, or MOVE_TO_INVOICE',
  })
  @IsOptional()
  dutySlipAction?: BookingDutySlipAction;

  @IsUUID(4, { message: 'targetBookingId must be a valid UUID' })
  @IsOptional()
  targetBookingId?: string;

  @IsUUID(4, { message: 'targetInvoiceId must be a valid UUID' })
  @IsOptional()
  targetInvoiceId?: string;

  @IsBoolean()
  @IsOptional()
  cancelEntireBill?: boolean;

  @IsString()
  @IsOptional()
  reason?: string;
}
