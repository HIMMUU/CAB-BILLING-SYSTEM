import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import PDFDocument from 'pdfkit';

@Injectable()
export class ReportsService {
  constructor(private readonly prisma: PrismaService) {}

  async getRevenueReport(startDate?: string, endDate?: string) {
    const invoices = await this.prisma.invoice.findMany({
      where: {
        invoiceDate: {
          gte: startDate ? new Date(startDate) : undefined,
          lte: endDate ? new Date(endDate) : undefined,
        },
      },
      orderBy: { invoiceDate: 'asc' },
    });

    let totalSubtotal = 0;
    let totalTax = 0;
    let totalAmount = 0;
    let totalPaid = 0;
    let totalDue = 0;

    const timelineMap = new Map<
      string,
      { date: string; revenue: number; collections: number }
    >();

    for (const invoice of invoices) {
      const sub = Number(invoice.subtotal);
      const tax = Number(invoice.totalTax);
      const amt = Number(invoice.totalAmount);
      const paid = Number(invoice.paidAmount);
      const due = Number(invoice.dueAmount);

      totalSubtotal += sub;
      totalTax += tax;
      totalAmount += amt;
      totalPaid += paid;
      totalDue += due;

      const dateStr = new Date(invoice.invoiceDate).toISOString().slice(0, 10);
      if (!timelineMap.has(dateStr)) {
        timelineMap.set(dateStr, { date: dateStr, revenue: 0, collections: 0 });
      }
      const entry = timelineMap.get(dateStr)!;
      entry.revenue += amt;
      entry.collections += paid;
    }

    const timeline = Array.from(timelineMap.values());
    return {
      summary: {
        totalSubtotal,
        totalTax,
        totalAmount,
        totalPaid,
        totalDue,
        invoiceCount: invoices.length,
      },
      timeline,
    };
  }

  async getBookingReport(startDate?: string, endDate?: string) {
    const dateQuery: any = {};
    if (startDate) dateQuery.gte = new Date(startDate);
    if (endDate) dateQuery.lte = new Date(endDate);

    const where =
      Object.keys(dateQuery).length > 0 ? { createdAt: dateQuery } : {};

    const [statusCounts, typeCounts, totalBookings] = await Promise.all([
      this.prisma.booking.groupBy({
        by: ['status'],
        _count: { _all: true },
        where,
      }),
      this.prisma.booking.groupBy({
        by: ['tripType'],
        _count: { _all: true },
        where,
      }),
      this.prisma.booking.count({
        where,
      }),
    ]);

    const statusBreakdown = statusCounts.reduce(
      (acc, curr) => {
        acc[curr.status] = curr._count._all;
        return acc;
      },
      {} as Record<string, number>,
    );

    const typeBreakdown = typeCounts.reduce(
      (acc, curr) => {
        acc[curr.tripType] = curr._count._all;
        return acc;
      },
      {} as Record<string, number>,
    );

    return {
      totalBookings,
      statusBreakdown,
      typeBreakdown,
    };
  }

  async getVehicleUtilizationReport(startDate?: string, endDate?: string) {
    const vehicles = await this.prisma.vehicle.findMany({
      include: {
        dutySlips: {
          where: {
            status: 'CLOSED',
            trip: {
              closedAt: {
                gte: startDate ? new Date(startDate) : undefined,
                lte: endDate ? new Date(endDate) : undefined,
              },
            },
          },
          include: {
            trip: true,
          },
        },
      },
    });

    const report = vehicles.map((v) => {
      let tripsCount = 0;
      let totalKm = 0;
      let totalRevenue = 0;

      for (const ds of v.dutySlips) {
        if (ds.trip) {
          tripsCount++;
          totalKm += Number(ds.trip.totalKm);
          totalRevenue += Number(ds.trip.totalAmount);
        }
      }

      return {
        vehicleId: v.id,
        vehicleNumber: v.vehicleNumber,
        model: v.model,
        vehicleType: v.vehicleType,
        status: v.status,
        tripsCount,
        totalKm,
        totalRevenue,
      };
    });

    report.sort((a, b) => b.tripsCount - a.tripsCount);
    return report;
  }

  async getDriverReport(startDate?: string, endDate?: string) {
    const drivers = await this.prisma.driver.findMany({
      include: {
        dutySlips: {
          where: {
            status: 'CLOSED',
            trip: {
              closedAt: {
                gte: startDate ? new Date(startDate) : undefined,
                lte: endDate ? new Date(endDate) : undefined,
              },
            },
          },
          include: {
            trip: true,
          },
        },
      },
    });

    const report = drivers.map((d) => {
      let tripsCount = 0;
      let totalKm = 0;
      let driverAllowance = 0;
      let totalRevenue = 0;

      for (const ds of d.dutySlips) {
        if (ds.trip) {
          tripsCount++;
          totalKm += Number(ds.trip.totalKm);
          driverAllowance += Number(ds.trip.driverAllowance);
          totalRevenue += Number(ds.trip.totalAmount);
        }
      }

      return {
        driverId: d.id,
        name: d.name,
        mobile: d.mobile,
        status: d.status,
        tripsCount,
        totalKm,
        driverAllowance,
        totalRevenue,
      };
    });

    report.sort((a, b) => b.tripsCount - a.tripsCount);
    return report;
  }

  async getOutstandingReport() {
    const outstandingInvoices = await this.prisma.invoice.findMany({
      where: {
        dueAmount: { gt: 0 },
        status: { notIn: ['VOID', 'PAID'] },
      },
      include: {
        customer: true,
      },
    });

    const today = new Date();
    const oneDayMs = 24 * 60 * 60 * 1000;

    const customerMap = new Map<
      string,
      {
        customerId: string;
        customerName: string;
        companyName: string | null;
        totalOutstanding: number;
        current: number;
        overdue1to30: number;
        overdue31to60: number;
        overdue61Plus: number;
      }
    >();

    for (const inv of outstandingInvoices) {
      const due = Number(inv.dueAmount);
      const dueDate = new Date(inv.dueDate);
      const diffDays = Math.floor(
        (today.getTime() - dueDate.getTime()) / oneDayMs,
      );

      const custId = inv.customerId;
      if (!customerMap.has(custId)) {
        customerMap.set(custId, {
          customerId: custId,
          customerName: inv.customer.name,
          companyName: inv.customer.companyName,
          totalOutstanding: 0,
          current: 0,
          overdue1to30: 0,
          overdue31to60: 0,
          overdue61Plus: 0,
        });
      }

      const entry = customerMap.get(custId)!;
      entry.totalOutstanding += due;

      if (diffDays <= 0) {
        entry.current += due;
      } else if (diffDays <= 30) {
        entry.overdue1to30 += due;
      } else if (diffDays <= 60) {
        entry.overdue31to60 += due;
      } else {
        entry.overdue61Plus += due;
      }
    }

    const ageingLedger = Array.from(customerMap.values());

    // Calculate global aggregates
    let globalCurrent = 0;
    let global1to30 = 0;
    let global31to60 = 0;
    let global61Plus = 0;
    let globalTotal = 0;

    for (const ledger of ageingLedger) {
      globalCurrent += ledger.current;
      global1to30 += ledger.overdue1to30;
      global31to60 += ledger.overdue31to60;
      global61Plus += ledger.overdue61Plus;
      globalTotal += ledger.totalOutstanding;
    }

    return {
      summary: {
        current: globalCurrent,
        overdue1to30: global1to30,
        overdue31to60: global31to60,
        overdue61Plus: global61Plus,
        totalOutstanding: globalTotal,
      },
      ledger: ageingLedger,
    };
  }

  async getBillRegisterData(query: {
    gstOption?: string;
    customerId?: string;
    state?: string;
    city?: string;
    gstNo?: string;
    gstNumber?: string;
    guestName?: string;
    employeeId?: string;
    billDateFrom?: string;
    billDateTo?: string;
    dutyDateFrom?: string;
    dutyDateTo?: string;
    monthOf?: string;
    billCoverNo?: string;
    recordPayment?: boolean;
  }) {
    const where: any = {};

    where.status = { not: 'VOID' };

    if (query.customerId) {
      where.customerId = query.customerId;
    }

    if (query.gstOption === 'GST') {
      where.customer = { gstNumber: { not: null, notIn: [''] } };
    } else if (query.gstOption === 'SERVICES_TAX') {
      where.customer = { OR: [{ gstNumber: null }, { gstNumber: '' }] };
    }

    if (query.billCoverNo) {
      where.invoiceNumber = {
        contains: query.billCoverNo,
        mode: 'insensitive',
      };
    }

    if (query.billDateFrom || query.billDateTo) {
      where.invoiceDate = {};
      if (query.billDateFrom)
        where.invoiceDate.gte = new Date(query.billDateFrom);
      if (query.billDateTo) where.invoiceDate.lte = new Date(query.billDateTo);
    }

    if (query.monthOf) {
      const [year, month] = query.monthOf.split('-').map(Number);
      const start = new Date(year, month - 1, 1);
      const end = new Date(year, month, 0, 23, 59, 59, 999);
      where.invoiceDate = { gte: start, lte: end };
    }

    if (query.state) {
      where.customer = {
        ...where.customer,
        billingAddress: { contains: query.state, mode: 'insensitive' },
      };
    }

    if (query.city) {
      where.customer = {
        ...where.customer,
        billingAddress: { contains: query.city, mode: 'insensitive' },
      };
    }

    const gstSearch = query.gstNo || query.gstNumber;
    if (gstSearch) {
      where.customer = {
        ...where.customer,
        gstNumber: { contains: gstSearch, mode: 'insensitive' },
      };
    }

    if (
      query.guestName ||
      query.employeeId ||
      query.dutyDateFrom ||
      query.dutyDateTo
    ) {
      where.items = {
        some: {
          trip: {
            booking: {
              guestName: query.guestName
                ? { contains: query.guestName, mode: 'insensitive' }
                : undefined,
              employeeId: query.employeeId
                ? { contains: query.employeeId, mode: 'insensitive' }
                : undefined,
              pickupDate:
                query.dutyDateFrom || query.dutyDateTo
                  ? {
                      gte: query.dutyDateFrom
                        ? new Date(query.dutyDateFrom)
                        : undefined,
                      lte: query.dutyDateTo
                        ? new Date(query.dutyDateTo)
                        : undefined,
                    }
                  : undefined,
            },
          },
        },
      };
    }

    const invoices = await this.prisma.invoice.findMany({
      where,
      orderBy: { invoiceDate: 'asc' },
      include: {
        customer: true,
        payments: {
          where: { status: 'SUCCESS' },
          orderBy: { paymentDate: 'asc' },
        },
        items: {
          include: {
            trip: {
              include: {
                booking: true,
              },
            },
          },
        },
      },
    });

    return invoices.map((inv, idx) => {
      const subtotal = Number(inv.subtotal);
      const toll = Number(inv.toll);
      const parking = Number(inv.parking);
      const mcd = Number(inv.mcd || 0);
      const stateTax = Number(inv.stateTax || 0);

      const discount = Number((inv as any).discount || 0);
      const basicAmt = Math.max(0, subtotal - discount - toll - parking - mcd - stateTax);
      const ptTaxes = toll + parking + mcd + stateTax;

      const total = Number(inv.totalAmount);
      const paidAmount = Number(inv.paidAmount || 0);
      const netBalance = Number(
        inv.dueAmount ?? Math.max(0, total - paidAmount),
      );
      const paymentStatus =
        inv.status === 'CANCELLED'
          ? 'CANCELLED'
          : netBalance <= 0 && total > 0
            ? 'PAID'
            : paidAmount > 0
              ? 'PARTIAL'
              : 'UNPAID';

      const paymentRecords = (inv.payments || []).map((p) => ({
        amount: Number(p.amount),
        paymentDate: new Date(p.paymentDate).toLocaleDateString('en-GB'),
        paymentMode: String(p.paymentMode || '').replace(/_/g, ' '),
        transactionReference: p.transactionReference || null,
      }));

      const paymentDetails =
        paymentRecords.length > 0
          ? paymentRecords
              .map((p) => {
                const ref = p.transactionReference
                  ? ` (${p.transactionReference})`
                  : '';
                return `${p.paymentDate} · ${p.paymentMode}${ref} · INR ${p.amount.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
              })
              .join('; ')
          : paidAmount > 0
            ? 'Direct / Manual Payment'
            : 'No payment recorded';

      // Extract unique guest names
      const guestNames =
        Array.from(
          new Set(
            inv.items
              .map((item) => item.trip?.booking?.guestName)
              .filter(Boolean),
          ),
        ).join(', ') || '.';

      return {
        sn: idx + 1,
        id: inv.id,
        billDate: new Date(inv.invoiceDate).toLocaleDateString('en-GB'),
        billNo: inv.invoiceNumber,
        clientName: inv.customer.name,
        gstNo: inv.customer?.gstNumber || '-',
        guestName: guestNames,
        basicAmt,
        ptTaxes,
        igst: Number(inv.igstAmount),
        cgst: Number(inv.cgstAmount),
        sgst: Number(inv.sgstAmount),
        total,
        paidAmount,
        netBalance,
        paymentStatus,
        paymentRecords,
        paymentDetails,
      };
    });
  }

  async generateBillRegisterPdf(query: {
    gstOption?: string;
    customerId?: string;
    state?: string;
    city?: string;
    gstNo?: string;
    gstNumber?: string;
    guestName?: string;
    employeeId?: string;
    billDateFrom?: string;
    billDateTo?: string;
    dutyDateFrom?: string;
    dutyDateTo?: string;
    monthOf?: string;
    billCoverNo?: string;
    recordPayment?: boolean;
  }): Promise<Buffer> {
    const includePayments = Boolean(query.recordPayment);
    const data = await this.getBillRegisterData(query);

    // Fetch tenant details
    const invoices = await this.prisma.invoice.findMany({
      where: {
        status: { not: 'VOID' },
        ...(query.customerId ? { customerId: query.customerId } : {}),
      },
      take: 1,
    });

    let tenantId = '';
    if (invoices.length > 0) {
      tenantId = invoices[0].tenantId;
    }
    const tenant = tenantId
      ? await this.prisma.tenant.findUnique({ where: { id: tenantId } })
      : await this.prisma.tenant.findFirst();

    const companyName = tenant?.name || 'TRAVEL DREAM';
    const companyAddress =
      tenant?.companyAddress ||
      'E57/A,HARI NAGAR EXTN-PART-II\nBADARPUR,NEW DELHI-110044 New Delhi Delhi\n110044';
    const companyPhone = tenant?.companyPhone || '9310632440 9560352484';
    const companyEmail = tenant?.companyEmail || 'traveldream1812@gmail.com';

    // Fetch logo and satisfaction badge if available
    const [logoBuffer, badgeBuffer] = await Promise.all([
      (async () => {
        const logoUrl = tenant?.logoUrl;
        if (
          logoUrl &&
          (logoUrl.startsWith('http://') || logoUrl.startsWith('https://'))
        ) {
          try {
            const res = await fetch(logoUrl, {
              signal: AbortSignal.timeout(3000),
            });
            if (res.ok) return Buffer.from(await res.arrayBuffer());
          } catch (e: any) {
            console.warn('Failed to fetch report tenant logo:', e.message);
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
          if (res.ok) return Buffer.from(await res.arrayBuffer());
        } catch (e: any) {
          console.warn('Failed to fetch satisfaction badge:', e.message);
        }
        return null;
      })(),
    ]);

    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({
        margin: 30,
        size: 'A4',
        layout: 'landscape',
      });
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
        minSize = 5.5,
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
        // Logo
        if (logoBuffer) {
          try {
            doc.image(logoBuffer, 30, 20, {
              width: 88,
              height: 42,
              fit: [88, 42],
            });
          } catch (e) {
            console.warn('Failed to draw logo on report:', e);
          }
        }

        // Company Details (Center, strictly bounded away from logo & right title)
        const centerX = 125;
        const centerW = 490; // 125..615 (right title starts at 625)
        const companyNameUpper = normalizeText(companyName).toUpperCase();
        const nameFontSize = fitFontSize(
          companyNameUpper,
          'Helvetica-Bold',
          centerW,
          14,
          9,
        );
        doc.fillColor('#000000').font('Helvetica-Bold').fontSize(nameFontSize);
        const nameH = doc.heightOfString(companyNameUpper, { width: centerW });
        doc.text(companyNameUpper, centerX, 18, {
          align: 'center',
          width: centerW,
        });

        const addrStr = normalizeText(companyAddress).replace(/\n+/g, ', ');
        const addrY = Math.max(36, 18 + nameH + 2);
        doc.font('Helvetica').fontSize(8.5);
        const addrH = addrStr
          ? doc.heightOfString(addrStr, { width: centerW })
          : 0;
        if (addrStr) {
          doc.text(addrStr, centerX, addrY, {
            align: 'center',
            width: centerW,
          });
        }

        const phoneStr = normalizeText(companyPhone).replace(/\n+/g, ', ');
        const emailStr = normalizeText(companyEmail);
        const contactCombined = `Contact No: ${phoneStr}   Email: ${emailStr}`;
        const contactY = Math.max(50, addrY + addrH + 2);
        doc.font('Helvetica').fontSize(8.5);
        const contactFont = fitFontSize(
          contactCombined,
          'Helvetica-Bold',
          centerW,
          8.5,
          6,
        );
        const contactH = doc
          .font('Helvetica-Bold')
          .fontSize(contactFont)
          .heightOfString(contactCombined, { width: centerW });
        doc.text(contactCombined, centerX, contactY, {
          align: 'center',
          width: centerW,
        });

        // Page number (Top Right)
        doc
          .font('Helvetica-Bold')
          .fontSize(9.5)
          .text(`Page No  ${pNum}`, 720, 18, {
            align: 'right',
            width: 95,
            lineBreak: false,
          });

        // Report Title (Right Side below Page No)
        const reportTitle = includePayments
          ? 'Bill & Payment Register'
          : 'Bill Register';
        doc
          .font('Helvetica-Bold')
          .fontSize(includePayments ? 12 : 13)
          .text(reportTitle, 625, 38, {
            align: 'right',
            width: 190,
            underline: true,
          });

        // Horizontal Line separating top brand info
        const dividerY = Math.max(68, contactY + contactH + 6);
        doc
          .moveTo(30, dividerY)
          .lineTo(815, dividerY)
          .lineWidth(0.5)
          .stroke('#000000');

        // Filter details (Left below horizontal line)
        let dateFilterStr = 'All Records';
        if (query.dutyDateFrom || query.dutyDateTo) {
          const startFmt = query.dutyDateFrom
            ? new Date(query.dutyDateFrom).toLocaleDateString('en-GB')
            : 'Start';
          const endFmt = query.dutyDateTo
            ? new Date(query.dutyDateTo).toLocaleDateString('en-GB')
            : 'End';
          dateFilterStr = `Duty Date From:-  ${startFmt} To  ${endFmt}`;
        } else if (query.billDateFrom || query.billDateTo) {
          const startFmt = query.billDateFrom
            ? new Date(query.billDateFrom).toLocaleDateString('en-GB')
            : 'Start';
          const endFmt = query.billDateTo
            ? new Date(query.billDateTo).toLocaleDateString('en-GB')
            : 'End';
          dateFilterStr = `Bill Date From:-  ${startFmt} To  ${endFmt}`;
        } else if (query.monthOf) {
          const parts = query.monthOf.split('-');
          dateFilterStr = `Month Of:-  ${parts[1]}/${parts[0]}`;
        }
        if (includePayments) {
          dateFilterStr += '   |   Includes Recorded Payments & Net Balance';
        }
        doc.font('Helvetica-Bold').fontSize(9.5);
        const filterH = doc.heightOfString(dateFilterStr, { width: 785 });
        doc.text(dateFilterStr, 30, dividerY + 6, { width: 785 });

        // Header bottom line
        const headerBottomY = Math.max(dividerY + 22, dividerY + 6 + filterH + 5);
        doc
          .moveTo(30, headerBottomY)
          .lineTo(815, headerBottomY)
          .lineWidth(1)
          .stroke('#000000');

        return headerBottomY + 5;
      };

      const formatInr = (val: number) =>
        val.toLocaleString('en-IN', {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        });

      const rawColDefs: Array<{
        key: string;
        label: string;
        w: number;
        align: 'left' | 'center' | 'right';
      }> = includePayments
        ? [
            { key: 'sn', label: 'S.N', w: 22, align: 'center' },
            { key: 'billDate', label: 'Bill Date', w: 48, align: 'left' },
            { key: 'billNo', label: 'Bill No', w: 58, align: 'left' },
            { key: 'clientName', label: 'Client Name', w: 100, align: 'left' },
            { key: 'gstNo', label: 'GST No.', w: 74, align: 'left' },
            { key: 'basicAmt', label: 'Basic Amt', w: 54, align: 'right' },
            { key: 'ptTaxes', label: 'P/T/Tax', w: 48, align: 'right' },
            { key: 'igst', label: 'IGST', w: 45, align: 'right' },
            { key: 'cgst', label: 'CGST', w: 45, align: 'right' },
            { key: 'sgst', label: 'SGST', w: 45, align: 'right' },
            { key: 'total', label: 'Bill Total', w: 57, align: 'right' },
            { key: 'paidAmount', label: 'Paid Amt', w: 57, align: 'right' },
            { key: 'netBalance', label: 'Net Bal.', w: 57, align: 'right' },
            { key: 'payInfo', label: 'Payment Info', w: 75, align: 'left' },
          ]
        : [
            { key: 'sn', label: 'S.N', w: 25, align: 'center' },
            { key: 'billDate', label: 'Bill Date', w: 65, align: 'left' },
            { key: 'billNo', label: 'Bill No', w: 65, align: 'left' },
            { key: 'clientName', label: 'Client Name', w: 160, align: 'left' },
            { key: 'gstNo', label: 'GST No.', w: 110, align: 'left' },
            { key: 'basicAmt', label: 'Basic Amt', w: 65, align: 'right' },
            { key: 'ptTaxes', label: 'P/T/Taxes', w: 65, align: 'right' },
            { key: 'igst', label: 'IGST', w: 55, align: 'right' },
            { key: 'cgst', label: 'CGST', w: 55, align: 'right' },
            { key: 'sgst', label: 'SGST', w: 55, align: 'right' },
            { key: 'total', label: 'Total', w: 65, align: 'right' },
          ];

      let cursorX = 30;
      const tableCols = rawColDefs.map((col) => {
        const mapped = { ...col, x: cursorX };
        cursorX += col.w;
        return mapped;
      });
      const colByKey = new Map(tableCols.map((c) => [c.key, c]));
      const dividerXs = tableCols.slice(1).map((c) => c.x);

      const drawTableHeader = (startY: number): number => {
        const headerFontSize = includePayments ? 7.5 : 8.5;
        doc.font('Helvetica-Bold').fontSize(headerFontSize);
        let maxHeaderH = 10;
        tableCols.forEach((col) => {
          const h = doc.heightOfString(col.label, { width: col.w - 6 });
          if (h > maxHeaderH) maxHeaderH = h;
        });
        const headerH = Math.max(20, maxHeaderH + 8);

        doc.rect(30, startY, 785, headerH).fill('#F8FAFC').stroke('#000000');
        doc
          .fillColor('#000000')
          .font('Helvetica-Bold')
          .fontSize(headerFontSize);

        tableCols.forEach((col) => {
          doc.text(col.label, col.x + 3, startY + 5, {
            width: col.w - 6,
            align: col.align,
          });
        });
        dividerXs.forEach((xCoord) => {
          doc
            .moveTo(xCoord, startY)
            .lineTo(xCoord, startY + headerH)
            .stroke('#000000');
        });
        return headerH;
      };

      // Draw page 1 header & table header
      let currentY = drawHeader(pageNum);
      currentY += drawTableHeader(currentY);

      // Variables to aggregate totals
      let grandBasicAmt = 0;
      let grandPtTaxes = 0;
      let grandIgst = 0;
      let grandCgst = 0;
      let grandSgst = 0;
      let grandTotal = 0;
      let grandPaidAmt = 0;
      let grandNetBalance = 0;

      // Iterate and draw rows
      const rowFontSize = includePayments ? 7 : 8;
      const numericKeys = new Set([
        'basicAmt',
        'ptTaxes',
        'igst',
        'cgst',
        'sgst',
        'total',
        'paidAmount',
        'netBalance',
      ]);

      data.forEach((row) => {
        grandBasicAmt += row.basicAmt;
        grandPtTaxes += row.ptTaxes;
        grandIgst += row.igst;
        grandCgst += row.cgst;
        grandSgst += row.sgst;
        grandTotal += row.total;
        grandPaidAmt += row.paidAmount;
        grandNetBalance += row.netBalance;

        const payInfoText = includePayments
          ? row.paymentRecords.length > 0
            ? `${row.paymentStatus}\n${row.paymentRecords
                .map((p) => {
                  const ref = p.transactionReference
                    ? ` (${normalizeText(p.transactionReference)})`
                    : '';
                  return `${p.paymentDate} ${p.paymentMode}${ref}`;
                })
                .join('\n')}`
            : row.paidAmount > 0
              ? `${row.paymentStatus} (Manual)`
              : row.paymentStatus
          : '';

        const cellValues: Record<
          string,
          { text: string; color?: string; fontSize: number; singleLine?: boolean }
        > = {
          sn: { text: row.sn.toString(), fontSize: rowFontSize },
          billDate: { text: normalizeText(row.billDate), fontSize: rowFontSize },
          billNo: { text: normalizeText(row.billNo), fontSize: rowFontSize },
          clientName: {
            text: normalizeText(row.clientName),
            fontSize: rowFontSize,
          },
          gstNo: {
            text: normalizeText(row.gstNo || '-'),
            fontSize: rowFontSize,
          },
          basicAmt: { text: formatInr(row.basicAmt), fontSize: rowFontSize },
          ptTaxes: { text: formatInr(row.ptTaxes), fontSize: rowFontSize },
          igst: { text: formatInr(row.igst), fontSize: rowFontSize },
          cgst: { text: formatInr(row.cgst), fontSize: rowFontSize },
          sgst: { text: formatInr(row.sgst), fontSize: rowFontSize },
          total: { text: formatInr(row.total), fontSize: rowFontSize },
          paidAmount: {
            text: formatInr(row.paidAmount),
            color: row.paidAmount > 0 ? '#047857' : '#475569',
            fontSize: rowFontSize,
          },
          netBalance: {
            text: formatInr(row.netBalance),
            color: row.netBalance > 0 ? '#B91C1C' : '#047857',
            fontSize: rowFontSize,
          },
          payInfo: {
            text: payInfoText,
            color:
              row.paymentStatus === 'PAID'
                ? '#047857'
                : row.paymentStatus === 'PARTIAL'
                  ? '#B45309'
                  : '#B91C1C',
            fontSize: rowFontSize,
          },
        };

        // Calculate dynamic row height across ALL columns so nothing ever overflows
        let maxCellHeight = 12;
        tableCols.forEach((col) => {
          const cell = cellValues[col.key];
          if (!cell) return;
          const innerW = col.w - 6;
          if (numericKeys.has(col.key)) {
            cell.fontSize = fitFontSize(
              cell.text,
              'Helvetica',
              innerW,
              rowFontSize,
              5,
            );
            cell.singleLine = true;
            doc.font('Helvetica').fontSize(cell.fontSize);
            maxCellHeight = Math.max(maxCellHeight, cell.fontSize + 2);
          } else {
            doc.font('Helvetica').fontSize(cell.fontSize);
            const h = doc.heightOfString(cell.text, { width: innerW });
            if (h > maxCellHeight) maxCellHeight = h;
          }
        });
        const rowHeight = Math.max(18, maxCellHeight + 6);

        // Check page overflow
        if (currentY + rowHeight > 540) {
          doc.addPage();
          pageNum++;
          currentY = drawHeader(pageNum);
          currentY += drawTableHeader(currentY);
        }

        // Draw Row cells
        tableCols.forEach((col) => {
          const cell = cellValues[col.key];
          if (!cell) return;
          doc
            .fillColor(cell.color || '#000000')
            .font('Helvetica')
            .fontSize(cell.fontSize);
          doc.text(cell.text, col.x + 3, currentY + 4, {
            width: col.w - 6,
            align: col.align,
            lineBreak: !cell.singleLine,
          });
        });

        // Draw borders for this row
        doc.fillColor('#000000');
        doc.rect(30, currentY, 785, rowHeight).stroke('#000000');
        dividerXs.forEach((xCoord) => {
          doc
            .moveTo(xCoord, currentY)
            .lineTo(xCoord, currentY + rowHeight)
            .stroke('#000000');
        });

        currentY += rowHeight;
      });

      // Draw Totals row (sized cleanly to fit large totals without wrapping/overflow)
      const totalFontSizeBase = includePayments ? 7.5 : 8.5;
      const totalValues: Record<
        string,
        { text: string; color?: string; fontSize: number }
      > = {
        basicAmt: { text: formatInr(grandBasicAmt), fontSize: totalFontSizeBase },
        ptTaxes: { text: formatInr(grandPtTaxes), fontSize: totalFontSizeBase },
        igst: { text: formatInr(grandIgst), fontSize: totalFontSizeBase },
        cgst: { text: formatInr(grandCgst), fontSize: totalFontSizeBase },
        sgst: { text: formatInr(grandSgst), fontSize: totalFontSizeBase },
        total: { text: formatInr(grandTotal), fontSize: totalFontSizeBase },
        paidAmount: {
          text: formatInr(grandPaidAmt),
          color: '#047857',
          fontSize: totalFontSizeBase,
        },
        netBalance: {
          text: formatInr(grandNetBalance),
          color: grandNetBalance > 0 ? '#B91C1C' : '#047857',
          fontSize: totalFontSizeBase,
        },
      };

      let maxTotalH = 10;
      tableCols.forEach((col) => {
        const val = totalValues[col.key];
        if (!val) return;
        val.fontSize = fitFontSize(
          val.text,
          'Helvetica-Bold',
          col.w - 6,
          totalFontSizeBase,
          5,
        );
        if (val.fontSize + 2 > maxTotalH) maxTotalH = val.fontSize + 2;
      });
      const totalRowHeight = Math.max(20, maxTotalH + 8);

      if (currentY + totalRowHeight > 540) {
        doc.addPage();
        pageNum++;
        currentY = drawHeader(pageNum);
        currentY += drawTableHeader(currentY);
      }

      doc
        .rect(30, currentY, 785, totalRowHeight)
        .fill('#F1F5F9')
        .stroke('#000000');
      doc
        .fillColor('#000000')
        .font('Helvetica-Bold')
        .fontSize(totalFontSizeBase);

      const firstNumericCol = colByKey.get('basicAmt')!;
      doc.text('TOTAL', 30 + 3, currentY + 5, {
        width: firstNumericCol.x - 30 - 6,
        align: 'right',
        lineBreak: false,
      });

      dividerXs.forEach((xCoord) => {
        doc
          .moveTo(xCoord, currentY)
          .lineTo(xCoord, currentY + totalRowHeight)
          .stroke('#000000');
      });

      tableCols.forEach((col) => {
        const val = totalValues[col.key];
        if (!val) return;
        doc
          .fillColor(val.color || '#000000')
          .font('Helvetica-Bold')
          .fontSize(val.fontSize);
        doc.text(val.text, col.x + 3, currentY + 5, {
          width: col.w - 6,
          align: col.align,
          lineBreak: false,
        });
      });

      currentY += totalRowHeight;

      if (includePayments) {
        const summaryHeight = 36;
        if (currentY + summaryHeight + 10 > 550) {
          doc.addPage();
          pageNum++;
          currentY = drawHeader(pageNum) + 5;
        } else {
          currentY += 12;
        }

        doc
          .rect(30, currentY, 785, summaryHeight)
          .fill('#F8FAFC')
          .stroke('#94A3B8');

        const summaryBoxes = [
          {
            label: 'TOTAL BILLS',
            value: `${data.length}`,
            color: '#0F172A',
            x: 42,
            w: 138,
          },
          {
            label: 'GROSS BILLED AMOUNT',
            value: `INR ${formatInr(grandTotal)}`,
            color: '#0F172A',
            x: 190,
            w: 205,
          },
          {
            label: 'TOTAL PAYMENT RECEIVED',
            value: `INR ${formatInr(grandPaidAmt)}`,
            color: '#047857',
            x: 405,
            w: 205,
          },
          {
            label: 'NET BALANCE AMOUNT DUE',
            value: `INR ${formatInr(grandNetBalance)}`,
            color: grandNetBalance > 0 ? '#B91C1C' : '#047857',
            x: 620,
            w: 185,
          },
        ];

        summaryBoxes.forEach((box) => {
          doc
            .fillColor('#64748B')
            .font('Helvetica-Bold')
            .fontSize(7)
            .text(box.label, box.x, currentY + 7, {
              width: box.w,
              lineBreak: false,
            });
          const valFont = fitFontSize(
            box.value,
            'Helvetica-Bold',
            box.w,
            10,
            6.5,
          );
          doc
            .fillColor(box.color)
            .font('Helvetica-Bold')
            .fontSize(valFont)
            .text(box.value, box.x, currentY + 18, {
              width: box.w,
              lineBreak: false,
            });
        });
      }

      doc.end();
    });
  }

  async getDutySlipRegisterData(query: {
    customerId?: string;
    driverId?: string;
    vehicleId?: string;
    status?: string;
    startDate?: string;
    endDate?: string;
    guestName?: string;
    employeeId?: string;
    dutySlipFrom?: string;
    dutySlipTo?: string;
    vehicleOwnership?: string;
    billingStatus?: string;
    dutyType?: string;
    state?: string;
    city?: string;
  }) {
    const where: any = {};

    if (query.driverId) {
      where.driverId = query.driverId;
    }
    if (query.vehicleId) {
      where.vehicleId = query.vehicleId;
    }
    if (query.status) {
      where.status = query.status;
    }

    // Duty Date Range (reportingTime)
    if (query.startDate || query.endDate) {
      where.reportingTime = {};
      if (query.startDate) where.reportingTime.gte = new Date(query.startDate);
      if (query.endDate) where.reportingTime.lte = new Date(query.endDate);
    }

    // Duty Slip Range
    if (query.dutySlipFrom || query.dutySlipTo) {
      where.dutySlipNumber = {};
      if (query.dutySlipFrom) where.dutySlipNumber.gte = query.dutySlipFrom;
      if (query.dutySlipTo) where.dutySlipNumber.lte = query.dutySlipTo;
    }

    // Vehicle Ownership: Own (O) vs Hired (H) vs Both (B)
    if (query.vehicleOwnership === 'O') {
      where.vehicle = {
        NOT: {
          vehicleType: { contains: 'hired', mode: 'insensitive' },
        },
      };
    } else if (query.vehicleOwnership === 'H') {
      where.vehicle = {
        vehicleType: { contains: 'hired', mode: 'insensitive' },
      };
    }

    // Billing Status: Billed (BI) vs UnBilled (UB) vs All (A)
    if (query.billingStatus === 'BI') {
      where.trip = {
        invoiceItems: {
          some: {},
        },
      };
    } else if (query.billingStatus === 'UB') {
      where.OR = [
        { trip: null },
        {
          trip: {
            invoiceItems: {
              none: {},
            },
          },
        },
      ];
    }

    // Booking & Customer Relations Nested Filters
    if (
      query.customerId ||
      query.guestName ||
      query.employeeId ||
      query.dutyType ||
      query.state ||
      query.city
    ) {
      where.booking = where.booking || {};

      if (query.customerId) {
        where.booking.customerId = query.customerId;
      }
      if (query.guestName) {
        where.booking.guestName = {
          contains: query.guestName,
          mode: 'insensitive',
        };
      }
      if (query.employeeId) {
        where.booking.employeeId = {
          contains: query.employeeId,
          mode: 'insensitive',
        };
      }
      if (query.dutyType) {
        where.booking.tripType = query.dutyType;
      }

      if (query.state || query.city) {
        const customerConditions: any[] = [];
        if (query.state) {
          customerConditions.push({
            billingAddress: { contains: query.state, mode: 'insensitive' },
          });
        }
        if (query.city) {
          customerConditions.push({
            billingAddress: { contains: query.city, mode: 'insensitive' },
          });
        }
        where.booking.customer = {
          AND: customerConditions,
        };
      }
    }

    const slips = await this.prisma.dutySlip.findMany({
      where,
      orderBy: { reportingTime: 'asc' },
      include: {
        booking: {
          include: {
            customer: true,
          },
        },
        driver: true,
        vehicle: true,
      },
    });

    return slips.map((slip, idx) => {
      const start = Number(slip.startKm) || 0;
      const end = Number(slip.endKm) || 0;
      const run = end > start ? end - start : 0;
      const clientName = slip.booking?.customer?.name || (slip as any).manualCustomerName || 'Direct Customer';
      const guestName = (slip as any).guestName || slip.booking?.guestName || '—';
      const driverName = slip.driver?.name || (slip as any).manualDriverName || 'Manual Driver';
      const vehicleNo = slip.vehicle?.vehicleNumber || (slip as any).manualVehicleNumber || 'Manual Vehicle';

      return {
        sn: idx + 1,
        id: slip.id,
        date: slip.reportingTime ? new Date(slip.reportingTime).toLocaleDateString('en-GB') : '-',
        slipNo: slip.dutySlipNumber || '-',
        clientName,
        guestName,
        driverName,
        vehicleNo,
        startKm: start,
        endKm: end > 0 ? end : '-',
        runKm: run > 0 ? run : '-',
        status: slip.status || 'OPEN',
      };
    });
  }

  async generateDutySlipRegisterPdf(query: {
    customerId?: string;
    driverId?: string;
    vehicleId?: string;
    status?: string;
    startDate?: string;
    endDate?: string;
    guestName?: string;
    employeeId?: string;
    dutySlipFrom?: string;
    dutySlipTo?: string;
    vehicleOwnership?: string;
    billingStatus?: string;
    dutyType?: string;
    state?: string;
    city?: string;
  }): Promise<Buffer> {
    const data = await this.getDutySlipRegisterData(query);

    // Fetch tenant details from first slip or first tenant
    let tenantId = '';
    if (data.length > 0) {
      const firstSlip = await this.prisma.dutySlip.findUnique({
        where: { id: data[0].id },
      });
      if (firstSlip) tenantId = firstSlip.tenantId;
    }
    const tenant = tenantId
      ? await this.prisma.tenant.findUnique({ where: { id: tenantId } })
      : await this.prisma.tenant.findFirst();

    const companyName = tenant?.name || 'TRAVEL DREAM';
    const companyAddress =
      tenant?.companyAddress ||
      'E57/A,HARI NAGAR EXTN-PART-II\nBADARPUR,NEW DELHI-110044 New Delhi Delhi\n110044';
    const companyPhone = tenant?.companyPhone || '9310632440 9560352484';
    const companyEmail = tenant?.companyEmail || 'traveldream1812@gmail.com';

    // Fetch logo
    const logoBuffer = await (async () => {
      const logoUrl = tenant?.logoUrl;
      if (
        logoUrl &&
        (logoUrl.startsWith('http://') || logoUrl.startsWith('https://'))
      ) {
        try {
          const res = await fetch(logoUrl, {
            signal: AbortSignal.timeout(3000),
          });
          if (res.ok) return Buffer.from(await res.arrayBuffer());
        } catch (e: any) {
          console.warn('Failed to fetch report tenant logo:', e.message);
        }
      }
      return null;
    })();

    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({
        margin: 30,
        size: 'A4',
        layout: 'landscape',
      });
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
        minSize = 5.5,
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
        // Logo
        if (logoBuffer) {
          try {
            doc.image(logoBuffer, 30, 20, {
              width: 88,
              height: 42,
              fit: [88, 42],
            });
          } catch (e) {
            console.warn('Failed to draw logo on report:', e);
          }
        }

        // Company Details (Center, strictly clear of logo x=30..118 and right title x=550..815)
        const centerX = 125;
        const centerW = 415; // 125..540
        const companyNameUpper = normalizeText(companyName).toUpperCase();
        const nameFontSize = fitFontSize(
          companyNameUpper,
          'Helvetica-Bold',
          centerW,
          14,
          9,
        );
        doc.fillColor('#000000').font('Helvetica-Bold').fontSize(nameFontSize);
        const nameH = doc.heightOfString(companyNameUpper, { width: centerW });
        doc.text(companyNameUpper, centerX, 18, {
          align: 'center',
          width: centerW,
        });

        const addrStr = normalizeText(companyAddress).replace(/\n+/g, ', ');
        const addrY = Math.max(36, 18 + nameH + 2);
        doc.font('Helvetica').fontSize(8.5);
        const addrH = addrStr
          ? doc.heightOfString(addrStr, { width: centerW })
          : 0;
        if (addrStr) {
          doc.text(addrStr, centerX, addrY, {
            align: 'center',
            width: centerW,
          });
        }

        const phoneStr = normalizeText(companyPhone).replace(/\n+/g, ', ');
        const emailStr = normalizeText(companyEmail);
        const contactCombined = `Contact No: ${phoneStr}   Email: ${emailStr}`;
        const contactY = Math.max(50, addrY + addrH + 2);
        const contactFont = fitFontSize(
          contactCombined,
          'Helvetica-Bold',
          centerW,
          8.5,
          6,
        );
        const contactH = doc
          .font('Helvetica-Bold')
          .fontSize(contactFont)
          .heightOfString(contactCombined, { width: centerW });
        doc.text(contactCombined, centerX, contactY, {
          align: 'center',
          width: centerW,
        });

        // Page number (Top Right)
        doc
          .font('Helvetica-Bold')
          .fontSize(9.5)
          .text(`Page No  ${pNum}`, 720, 18, {
            align: 'right',
            width: 95,
            lineBreak: false,
          });

        // Report Title (Right Side below Page No)
        doc
          .font('Helvetica-Bold')
          .fontSize(13)
          .text('Duty Slip Operational Register', 550, 38, {
            align: 'right',
            width: 265,
            underline: true,
          });

        // Horizontal Line separating top brand info
        const dividerY = Math.max(68, contactY + contactH + 6);
        doc
          .moveTo(30, dividerY)
          .lineTo(815, dividerY)
          .lineWidth(0.5)
          .stroke('#000000');

        // Filter details (Left below horizontal line)
        let filterStr = 'All Records';
        if (query.startDate || query.endDate) {
          const startFmt = query.startDate
            ? new Date(query.startDate).toLocaleDateString('en-GB')
            : 'Start';
          const endFmt = query.endDate
            ? new Date(query.endDate).toLocaleDateString('en-GB')
            : 'End';
          filterStr = `Date range:-  ${startFmt} To  ${endFmt}`;
        }
        doc.font('Helvetica-Bold').fontSize(9.5);
        const filterH = doc.heightOfString(filterStr, { width: 785 });
        doc.text(filterStr, 30, dividerY + 6, { width: 785 });

        // Header bottom line
        const headerBottomY = Math.max(dividerY + 22, dividerY + 6 + filterH + 5);
        doc
          .moveTo(30, headerBottomY)
          .lineTo(815, headerBottomY)
          .lineWidth(1)
          .stroke('#000000');

        return headerBottomY + 5;
      };

      const cols: Array<{
        key: string;
        label: string;
        x: number;
        w: number;
        align: 'left' | 'center' | 'right';
      }> = [
        { key: 'sn', label: 'S.N', x: 30, w: 25, align: 'center' },
        { key: 'date', label: 'Duty Date', x: 55, w: 65, align: 'left' },
        { key: 'slipNo', label: 'Slip No', x: 120, w: 65, align: 'left' },
        { key: 'clientName', label: 'Client Name', x: 185, w: 140, align: 'left' },
        { key: 'guestName', label: 'Guest Name', x: 325, w: 100, align: 'left' },
        { key: 'driverName', label: 'Driver', x: 425, w: 100, align: 'left' },
        { key: 'vehicleNo', label: 'Car / Vehicle No', x: 525, w: 70, align: 'left' },
        { key: 'startKm', label: 'Start KM', x: 595, w: 50, align: 'right' },
        { key: 'endKm', label: 'End KM', x: 645, w: 50, align: 'right' },
        { key: 'runKm', label: 'Run KM', x: 695, w: 50, align: 'right' },
        { key: 'status', label: 'Status', x: 745, w: 70, align: 'center' },
      ];

      const drawTableHeader = (startY: number): number => {
        doc.font('Helvetica-Bold').fontSize(8.5);
        let maxHeaderH = 10;
        cols.forEach((col) => {
          const h = doc.heightOfString(col.label, { width: col.w - 6 });
          if (h > maxHeaderH) maxHeaderH = h;
        });
        const headerH = Math.max(20, maxHeaderH + 8);

        doc.rect(30, startY, 785, headerH).fill('#F8FAFC').stroke('#000000');
        doc.fillColor('#000000').font('Helvetica-Bold').fontSize(8.5);

        cols.forEach((col) => {
          doc.text(col.label, col.x + 3, startY + 5, {
            width: col.w - 6,
            align: col.align,
          });
          if (col.x > 30) {
            doc
              .moveTo(col.x, startY)
              .lineTo(col.x, startY + headerH)
              .stroke('#000000');
          }
        });
        return headerH;
      };

      // Draw page 1 header & table header
      let currentY = drawHeader(pageNum);
      currentY += drawTableHeader(currentY);

      // Iterate and draw rows
      data.forEach((row) => {
        const cellValues: Record<string, string> = {
          sn: row.sn.toString(),
          date: normalizeText(row.date),
          slipNo: normalizeText(row.slipNo),
          clientName: normalizeText(row.clientName),
          guestName: normalizeText(row.guestName),
          driverName: normalizeText(row.driverName),
          vehicleNo: normalizeText(row.vehicleNo),
          startKm: normalizeText(row.startKm),
          endKm: normalizeText(row.endKm),
          runKm: normalizeText(row.runKm),
          status: normalizeText(row.status),
        };

        // Calculate dynamic row height across ALL columns with regular font
        doc.font('Helvetica').fontSize(8);
        let maxCellHeight = 12;
        cols.forEach((col) => {
          const h = doc.heightOfString(cellValues[col.key] || '', {
            width: col.w - 6,
          });
          if (h > maxCellHeight) maxCellHeight = h;
        });

        const rowHeight = Math.max(18, maxCellHeight + 6);

        // Check page overflow
        if (currentY + rowHeight > 540) {
          doc.addPage();
          pageNum++;
          currentY = drawHeader(pageNum);
          currentY += drawTableHeader(currentY);
        }

        // Draw Row cells
        doc.fillColor('#000000').font('Helvetica').fontSize(8);
        cols.forEach((col) => {
          doc.text(cellValues[col.key] || '', col.x + 3, currentY + 4, {
            width: col.w - 6,
            align: col.align,
          });
        });

        // Draw borders for this row
        doc.rect(30, currentY, 785, rowHeight).stroke('#000000');

        const colsX = [55, 120, 185, 325, 425, 525, 595, 645, 695, 745];
        colsX.forEach((xCoord) => {
          doc
            .moveTo(xCoord, currentY)
            .lineTo(xCoord, currentY + rowHeight)
            .stroke('#000000');
        });

        currentY += rowHeight;
      });

      doc.end();
    });
  }
}
