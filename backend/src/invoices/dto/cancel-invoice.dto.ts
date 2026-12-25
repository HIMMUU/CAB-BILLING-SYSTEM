import { IsEnum, IsOptional, IsString, IsUUID } from 'class-validator';

export enum InvoiceDutySlipAction {
  OPEN_FOR_REBILL = 'OPEN_FOR_REBILL',
  MARK_BILLED_AND_CANCEL = 'MARK_BILLED_AND_CANCEL',
  MOVE_TO_INVOICE = 'MOVE_TO_INVOICE',
}

export class CancelInvoiceDto {
  @IsEnum(InvoiceDutySlipAction, {
    message:
      'dutySlipAction must be OPEN_FOR_REBILL, MARK_BILLED_AND_CANCEL, or MOVE_TO_INVOICE',
  })
  @IsOptional()
  dutySlipAction?: InvoiceDutySlipAction;

  @IsUUID(4, { message: 'targetInvoiceId must be a valid UUID' })
  @IsOptional()
  targetInvoiceId?: string;

  @IsString()
  @IsOptional()
  reason?: string;
}
