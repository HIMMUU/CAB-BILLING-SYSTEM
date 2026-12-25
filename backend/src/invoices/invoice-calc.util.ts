import { InvoiceStatus, Prisma } from '@prisma/client';

/**
 * Recalculates and persists invoice financial totals inside an active Prisma transaction.
 * Used across invoice cancellation, item reassignment, and booking cancellation.
 */
export async function recalculateInvoiceInTx(tx: any, invoiceId: string) {
  const invoice = await tx.invoice.findUnique({
    where: { id: invoiceId },
    include: {
      items: {
        include: {
          trip: true,
        },
      },
    },
  });
  if (!invoice) return null;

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
    if (!trip) continue;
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
  const discount = Math.min(
    Math.max(0, Number(invoice.discount || 0)),
    totalBaseFare,
  );

  const subtotal =
    baseFare +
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
  if (
    status !== InvoiceStatus.CANCELLED &&
    status !== InvoiceStatus.VOID
  ) {
    if (dueAmount === 0 && totalAmount > 0) {
      status = InvoiceStatus.PAID;
    } else if (paidAmount > 0) {
      status = InvoiceStatus.PARTIALLY_PAID;
    } else {
      status = InvoiceStatus.UNPAID;
    }
  }

  return tx.invoice.update({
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
}

export function mergePricingSnapshot(
  existing: unknown,
  patch: Record<string, unknown>,
): Prisma.InputJsonObject {
  const base =
    existing && typeof existing === 'object' && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
  return { ...base, ...patch } as Prisma.InputJsonObject;
}
