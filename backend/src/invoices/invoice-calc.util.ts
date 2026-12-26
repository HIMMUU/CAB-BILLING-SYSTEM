import { InvoiceStatus, Prisma } from '@prisma/client';

export interface SyncLogger {
  warn(message: string): void;
  log?(message: string): void;
}

export interface InvoiceDriftDetail {
  invoiceId: string;
  invoiceNumber: string;
  reasons: string[];
  previousTotal: number;
  recomputedTotal: number;
  previousSubtotal: number;
  recomputedSubtotal: number;
  updatedItemsCount: number;
}

const EPS = 0.009;
const nearlyEqual = (a: number, b: number) => Math.abs(a - b) <= EPS;
const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

export function computeTripSubtotal(trip: any): number {
  if (!trip) return 0;
  return round2(
    Number(trip.baseFareCharged || 0) +
      Number(trip.extraKmCharged || 0) +
      Number(trip.toll || 0) +
      Number(trip.parking || 0) +
      Number(trip.stateTaxCharged || 0) +
      Number(trip.mcdCharged || 0) +
      Number(trip.nightChargesCharged || 0) +
      Number(trip.extraHoursCharged || 0) +
      Number(trip.driverAllowance || 0) +
      Number(trip.miscChargesCharged || trip.extraCharges || 0),
  );
}

/**
 * Pure computation of an invoice's totals and per-item amounts from its linked trips.
 * Also reports exact drift reasons when persisted invoice/item rows disagree with live trip charges.
 */
export function computeInvoiceTotals(invoice: any) {
  const items = Array.isArray(invoice?.items) ? invoice.items : [];
  let baseFare = 0;
  let extraKmCharges = 0;
  let extraHourCharges = 0;
  let toll = 0;
  let parking = 0;
  let stateTax = 0;
  let mcd = 0;
  let nightCharges = 0;
  let miscCharges = 0;

  const reasons: string[] = [];
  const itemUpdates: Array<{
    id: string;
    previousAmount: number;
    amount: number;
    description?: string;
  }> = [];

  for (const item of items) {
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

    const expectedItemAmount = computeTripSubtotal(trip);
    const currentItemAmount = round2(Number(item.amount || 0));
    const expectedDesc =
      trip.dutySlip?.dutySlipNumber && trip.booking?.pickupLocation
        ? `Duty Slip: ${trip.dutySlip.dutySlipNumber}, Route: ${trip.booking.pickupLocation} to ${trip.booking.dropLocation}`
        : undefined;
    const descChanged =
      expectedDesc !== undefined &&
      item.description !== expectedDesc &&
      typeof item.description === 'string' &&
      item.description.startsWith('Duty Slip:');

    if (!nearlyEqual(currentItemAmount, expectedItemAmount) || descChanged) {
      itemUpdates.push({
        id: item.id,
        previousAmount: currentItemAmount,
        amount: expectedItemAmount,
        ...(descChanged ? { description: expectedDesc } : {}),
      });
      if (!nearlyEqual(currentItemAmount, expectedItemAmount)) {
        reasons.push(
          `InvoiceItem ${item.id} (DS ${trip.dutySlip?.dutySlipNumber || trip.dutySlipId}): stored amount ${currentItemAmount.toFixed(2)} != live trip total ${expectedItemAmount.toFixed(2)}`,
        );
      }
    }
  }

  baseFare = round2(baseFare);
  extraKmCharges = round2(extraKmCharges);
  extraHourCharges = round2(extraHourCharges);
  toll = round2(toll);
  parking = round2(parking);
  stateTax = round2(stateTax);
  mcd = round2(mcd);
  nightCharges = round2(nightCharges);
  miscCharges = round2(miscCharges);

  const totalBaseFare = round2(baseFare + extraKmCharges + extraHourCharges);
  const discount = round2(
    Math.min(Math.max(0, Number(invoice?.discount || 0)), totalBaseFare),
  );

  const subtotal = round2(
    baseFare +
      extraKmCharges +
      extraHourCharges +
      toll +
      parking +
      stateTax +
      mcd +
      nightCharges +
      miscCharges,
  );

  const nonTaxableExtras = round2(toll + parking + mcd + stateTax);
  const gstTaxableAmount = round2(
    Math.max(0, subtotal - discount - nonTaxableExtras),
  );

  const cgstRate = Number(invoice?.cgstRate || 0);
  const sgstRate = Number(invoice?.sgstRate || 0);
  const igstRate = Number(invoice?.igstRate || 0);

  const cgstAmount = round2((gstTaxableAmount * cgstRate) / 100);
  const sgstAmount = round2((gstTaxableAmount * sgstRate) / 100);
  const igstAmount = round2((gstTaxableAmount * igstRate) / 100);
  const totalTax = round2(cgstAmount + sgstAmount + igstAmount);

  const isRcm = !!invoice?.isRcm;
  const totalAmount = round2(
    isRcm ? subtotal - discount : subtotal - discount + totalTax,
  );
  const paidAmount = round2(Number(invoice?.paidAmount || 0));
  const dueAmount = round2(Math.max(0, totalAmount - paidAmount));

  let status: InvoiceStatus = invoice?.status;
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

  const prevSubtotal = round2(Number(invoice?.subtotal || 0));
  const prevTotal = round2(Number(invoice?.totalAmount || 0));
  const prevDue = round2(Number(invoice?.dueAmount || 0));
  const prevExtraHr = round2(Number(invoice?.extraHourCharges || 0));

  if (!nearlyEqual(prevSubtotal, subtotal)) {
    reasons.push(
      `Invoice subtotal drift: stored ${prevSubtotal.toFixed(2)} != recomputed ${subtotal.toFixed(2)}`,
    );
  }
  if (!nearlyEqual(prevTotal, totalAmount)) {
    reasons.push(
      `Invoice totalAmount drift: stored ${prevTotal.toFixed(2)} != recomputed ${totalAmount.toFixed(2)}`,
    );
  }
  if (!nearlyEqual(prevDue, dueAmount)) {
    reasons.push(
      `Invoice dueAmount drift: stored ${prevDue.toFixed(2)} != recomputed ${dueAmount.toFixed(2)}`,
    );
  }
  if (!nearlyEqual(prevExtraHr, extraHourCharges)) {
    reasons.push(
      `Invoice extraHourCharges drift: stored ${prevExtraHr.toFixed(2)} != recomputed ${extraHourCharges.toFixed(2)} (previously may have been folded into miscCharges by TripsService)`,
    );
  }
  if (invoice?.status && status !== invoice.status) {
    reasons.push(
      `Invoice status drift: stored ${invoice.status} != recomputed ${status}`,
    );
  }

  const hasDrift =
    itemUpdates.length > 0 ||
    !nearlyEqual(Number(invoice?.baseFare || 0), baseFare) ||
    !nearlyEqual(Number(invoice?.extraKmCharges || 0), extraKmCharges) ||
    !nearlyEqual(prevExtraHr, extraHourCharges) ||
    !nearlyEqual(Number(invoice?.discount || 0), discount) ||
    !nearlyEqual(Number(invoice?.toll || 0), toll) ||
    !nearlyEqual(Number(invoice?.parking || 0), parking) ||
    !nearlyEqual(Number(invoice?.stateTax || 0), stateTax) ||
    !nearlyEqual(Number(invoice?.mcd || 0), mcd) ||
    !nearlyEqual(Number(invoice?.nightCharges || 0), nightCharges) ||
    !nearlyEqual(Number(invoice?.miscCharges || 0), miscCharges) ||
    !nearlyEqual(prevSubtotal, subtotal) ||
    !nearlyEqual(Number(invoice?.cgstAmount || 0), cgstAmount) ||
    !nearlyEqual(Number(invoice?.sgstAmount || 0), sgstAmount) ||
    !nearlyEqual(Number(invoice?.igstAmount || 0), igstAmount) ||
    !nearlyEqual(Number(invoice?.totalTax || 0), totalTax) ||
    !nearlyEqual(prevTotal, totalAmount) ||
    !nearlyEqual(prevDue, dueAmount) ||
    (invoice?.status && status !== invoice.status);

  return {
    fields: {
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
      status,
    },
    itemUpdates,
    hasDrift,
    reasons,
    prevSubtotal,
    prevTotal,
  };
}

/**
 * Syncs a linked Trip record from its DutySlip when the DutySlip was edited after the Trip
 * (or directly during PATCH /duty-slips/:id), then recalculates all linked invoices.
 */
export async function syncTripFromDutySlipInTx(
  tx: any,
  dutySlipId: string,
  options: {
    force?: boolean;
    changedFields?: string[];
    explicitPricingSnapshot?: boolean;
    logger?: SyncLogger;
    reasonPrefix?: string;
  } = {},
): Promise<{ synced: boolean; invoiceIds: string[]; reasons: string[] }> {
  const slip = await tx.dutySlip.findUnique({
    where: { id: dutySlipId },
    include: {
      booking: true,
      trip: {
        include: {
          invoiceItems: {
            select: { invoiceId: true },
          },
        },
      },
    },
  });

  if (!slip || !slip.trip) {
    return { synced: false, invoiceIds: [], reasons: [] };
  }

  const trip = slip.trip;
  const slipUpdatedAt = slip.updatedAt ? new Date(slip.updatedAt).getTime() : 0;
  const tripUpdatedAt = trip.updatedAt ? new Date(trip.updatedAt).getTime() : 0;
  const slipIsNewer = slipUpdatedAt - tripUpdatedAt > 1000;

  if (!options.force && !slipIsNewer) {
    return { synced: false, invoiceIds: [], reasons: [] };
  }

  const changed = new Set(options.changedFields || []);
  const shouldUpdateField = (key: string) =>
    !options.changedFields || changed.has(key);

  const reasons: string[] = [];
  const updateData: Record<string, unknown> = {};

  const trackNum = (
    label: string,
    tripField: string,
    currentVal: unknown,
    nextVal: number,
  ) => {
    const cur = round2(Number(currentVal || 0));
    const nxt = round2(nextVal);
    if (!nearlyEqual(cur, nxt)) {
      updateData[tripField] = nxt;
      reasons.push(`${label}: ${cur.toFixed(2)} -> ${nxt.toFixed(2)}`);
    }
  };

  // Sync odometer & duration
  if (shouldUpdateField('startKm') && slip.startKm !== null && slip.startKm !== undefined) {
    trackNum('startKm', 'startKm', trip.startKm, Number(slip.startKm));
  }
  if (shouldUpdateField('endKm') && slip.endKm !== null && slip.endKm !== undefined) {
    trackNum('endKm', 'endKm', trip.endKm, Number(slip.endKm));
  }
  const nextStartKm =
    updateData.startKm !== undefined ? Number(updateData.startKm) : Number(trip.startKm || 0);
  const nextEndKm =
    updateData.endKm !== undefined ? Number(updateData.endKm) : Number(trip.endKm || 0);
  if (nextEndKm >= nextStartKm) {
    trackNum('totalKm', 'totalKm', trip.totalKm, nextEndKm - nextStartKm);
  }

  if (shouldUpdateField('startDateTime') && slip.startDateTime) {
    const cur = trip.startDateTime ? new Date(trip.startDateTime).getTime() : 0;
    const nxt = new Date(slip.startDateTime).getTime();
    if (Math.abs(cur - nxt) > 1000) {
      updateData.startDateTime = slip.startDateTime;
      reasons.push('startDateTime updated');
    }
  }
  if (shouldUpdateField('endDateTime') && slip.endDateTime) {
    const cur = trip.endDateTime ? new Date(trip.endDateTime).getTime() : 0;
    const nxt = new Date(slip.endDateTime).getTime();
    if (Math.abs(cur - nxt) > 1000) {
      updateData.endDateTime = slip.endDateTime;
      reasons.push('endDateTime updated');
    }
  }

  const nextStartDt = (updateData.startDateTime || trip.startDateTime) as Date | null;
  const nextEndDt = (updateData.endDateTime || trip.endDateTime) as Date | null;
  if (nextStartDt && nextEndDt && new Date(nextEndDt) >= new Date(nextStartDt)) {
    const diffMs = new Date(nextEndDt).getTime() - new Date(nextStartDt).getTime();
    const calcHours = round2(diffMs / (1000 * 60 * 60));
    trackNum('totalHours', 'totalHours', trip.totalHours, calcHours);

    const getIstDateString = (dt: Date | string) => {
      const d = new Date(dt);
      return isNaN(d.getTime())
        ? ''
        : d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    };
    const startStr = getIstDateString(nextStartDt);
    const endStr = getIstDateString(nextEndDt);
    if (startStr && endStr) {
      const diffDaysMs = new Date(endStr).getTime() - new Date(startStr).getTime();
      const calcDays = Math.max(1, Math.round(diffDaysMs / (1000 * 60 * 60 * 24)) + 1);
      if (Number(trip.totalDays || 1) !== calcDays) {
        updateData.totalDays = calcDays;
        reasons.push(`totalDays: ${trip.totalDays} -> ${calcDays}`);
      }
    }
  }

  // Sync incidental charges directly from DutySlip
  if (shouldUpdateField('toll')) {
    trackNum('toll', 'toll', trip.toll, Number(slip.toll || 0));
  }
  if (shouldUpdateField('parking')) {
    trackNum('parking', 'parking', trip.parking, Number(slip.parking || 0));
  }
  if (shouldUpdateField('stateTax')) {
    trackNum('stateTaxCharged', 'stateTaxCharged', trip.stateTaxCharged, Number(slip.stateTax || 0));
  }
  if (shouldUpdateField('mcd')) {
    trackNum('mcdCharged', 'mcdCharged', trip.mcdCharged, Number(slip.mcd || 0));
  }
  if (shouldUpdateField('driverAllowance')) {
    trackNum(
      'driverAllowance',
      'driverAllowance',
      trip.driverAllowance,
      Number(slip.driverAllowance || 0),
    );
  }
  if (shouldUpdateField('nightCharges')) {
    const isOutstation = slip.booking?.tripType === 'OUTSTATION';
    trackNum(
      'nightChargesCharged',
      'nightChargesCharged',
      trip.nightChargesCharged,
      isOutstation ? 0 : Number(slip.nightCharges || 0),
    );
  }
  if (shouldUpdateField('extraCharges')) {
    const misc = Number(slip.extraCharges || 0);
    trackNum('miscChargesCharged', 'miscChargesCharged', trip.miscChargesCharged, misc);
    if (!nearlyEqual(Number(trip.extraCharges || 0), misc)) {
      updateData.extraCharges = round2(misc);
    }
  }

  // Sync commercial base/extra charges from pricingSnapshot / baseFare when updated
  const snap =
    slip.pricingSnapshot &&
    typeof slip.pricingSnapshot === 'object' &&
    !Array.isArray(slip.pricingSnapshot)
      ? (slip.pricingSnapshot as Record<string, unknown>)
      : null;

  if (options.force && (options.explicitPricingSnapshot || shouldUpdateField('baseFare'))) {
    if (snap?.isFlexible === true && Array.isArray(snap.items)) {
      const customSum = snap.items.reduce(
        (sum: number, item: any) => sum + (Number(item?.amount) || 0),
        0,
      );
      trackNum('baseFareCharged (flexible items sum)', 'baseFareCharged', trip.baseFareCharged, customSum);
      trackNum('extraKmCharged (flexible)', 'extraKmCharged', trip.extraKmCharged, 0);
      trackNum('extraHoursCharged (flexible)', 'extraHoursCharged', trip.extraHoursCharged, 0);
    } else if (shouldUpdateField('baseFare') && slip.baseFare !== null && slip.baseFare !== undefined) {
      trackNum('baseFareCharged', 'baseFareCharged', trip.baseFareCharged, Number(slip.baseFare));
    }
  } else if (!options.force && slipIsNewer) {
    if (snap?.isFlexible === true && Array.isArray(snap.items)) {
      const customSum = snap.items.reduce(
        (sum: number, item: any) => sum + (Number(item?.amount) || 0),
        0,
      );
      trackNum('baseFareCharged (flexible items sum)', 'baseFareCharged', trip.baseFareCharged, customSum);
    }
  }

  if (Object.keys(updateData).length === 0) {
    return { synced: false, invoiceIds: [], reasons: [] };
  }

  const mergedTrip = { ...trip, ...updateData };
  const recomputedTripTotal = computeTripSubtotal(mergedTrip);
  if (!nearlyEqual(Number(trip.totalAmount || 0), recomputedTripTotal)) {
    updateData.totalAmount = recomputedTripTotal;
    reasons.push(
      `totalAmount: ${round2(Number(trip.totalAmount || 0)).toFixed(2)} -> ${recomputedTripTotal.toFixed(2)}`,
    );
  }

  await tx.trip.update({
    where: { id: trip.id },
    data: updateData,
  });

  const prefix =
    options.reasonPrefix ||
    `DutySlip ${slip.dutySlipNumber} had unsynced changes compared to Trip ${trip.id}`;
  options.logger?.warn?.(
    `[InvoiceSync] ${prefix}. Synced fields: ${reasons.join('; ')}`,
  );

  const invoiceIds = Array.from(
    new Set(
      (trip.invoiceItems || [])
        .map((item: { invoiceId: string }) => item.invoiceId)
        .filter(Boolean),
    ),
  ) as string[];

  for (const invId of invoiceIds) {
    await recalculateInvoiceInTx(tx, invId, options.logger);
  }

  return { synced: true, invoiceIds, reasons };
}

/**
 * Recalculates and persists invoice financial totals and line-item amounts
 * inside an active Prisma transaction. Single source of truth across all modules.
 */
export async function recalculateInvoiceInTx(
  tx: any,
  invoiceId: string,
  logger?: SyncLogger,
): Promise<any> {
  const invoice = await tx.invoice.findUnique({
    where: { id: invoiceId },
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
  if (!invoice) return null;

  const computed = computeInvoiceTotals(invoice);

  // Sync stale InvoiceItem.amount / description so line items always match live trip totals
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

  if (computed.hasDrift && computed.reasons.length > 0) {
    logger?.warn?.(
      `[InvoiceSync] Recalculated invoice ${invoice.invoiceNumber} (${invoice.id}) due to amount drift: ${computed.reasons.join(' | ')}`,
    );
  }

  if (
    invoice.status === InvoiceStatus.CANCELLED ||
    invoice.status === InvoiceStatus.VOID
  ) {
    return invoice;
  }

  return tx.invoice.update({
    where: { id: invoiceId },
    data: computed.fields,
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
