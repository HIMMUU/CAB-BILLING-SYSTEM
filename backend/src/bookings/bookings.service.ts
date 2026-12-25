import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateBookingDto } from './dto/create-booking.dto';
import { UpdateBookingDto } from './dto/update-booking.dto';
import {
  BookingDutySlipAction,
  CancelBookingDto,
} from './dto/cancel-booking.dto';
import {
  mergePricingSnapshot,
  recalculateInvoiceInTx,
} from '../invoices/invoice-calc.util';
import {
  BookingStatus,
  AssignmentStatus,
  DriverStatus,
  VehicleStatus,
  DutySlipStatus,
  InvoiceStatus,
} from '@prisma/client';

@Injectable()
export class BookingsService {
  constructor(private readonly prisma: PrismaService) {}

  async create(dto: CreateBookingDto) {
    // 1. Verify customer exists
    const customer = await this.prisma.customer.findUnique({
      where: { id: dto.customerId },
    });

    if (!customer) {
      throw new NotFoundException('Customer not found');
    }

    // 2. Generate a unique booking number
    const count = await this.prisma.booking.count();
    let bookingNumber = '';
    let isUnique = false;
    let currentVal = count + 1;
    while (!isUnique) {
      bookingNumber = String(currentVal);
      const existing = await this.prisma.booking.findFirst({
        where: { bookingNumber },
      });
      if (!existing) {
        isUnique = true;
      } else {
        currentVal++;
      }
    }

    const pickupDateObj = new Date(dto.pickupDate);

    let targetDriverId = dto.driverId;
    let targetVehicleId = dto.vehicleId;

    if (!targetDriverId && (dto.manualDriverName || dto.manualDriverMobile)) {
      const cleanMobile = dto.manualDriverMobile?.trim();
      let existingDriver: any = null;
      if (cleanMobile) {
        existingDriver = await this.prisma.driver.findFirst({
          where: { tenantId: customer.tenantId, mobile: cleanMobile },
        });
      }
      if (!existingDriver && dto.manualDriverName?.trim()) {
        existingDriver = await this.prisma.driver.findFirst({
          where: { tenantId: customer.tenantId, name: dto.manualDriverName.trim() },
        });
      }
      if (!existingDriver) {
        const mobile =
          cleanMobile ||
          ('MANUAL-' + Date.now().toString().slice(-8) + Math.floor(100 + Math.random() * 900)).slice(0, 20);
        const licNum =
          ('MANUAL-' + Date.now().toString().slice(-8) + Math.floor(100 + Math.random() * 900)).slice(0, 50);
        try {
          existingDriver = await this.prisma.driver.create({
            data: {
              tenantId: customer.tenantId,
              name: dto.manualDriverName || 'Manual Driver',
              mobile,
              licenseNumber: licNum,
              licenseExpiry: new Date(Date.now() + 365 * 24 * 3600 * 1000),
              address: 'Vendor / Ad-hoc Cab Driver',
              emergencyContact: mobile,
              status: DriverStatus.AVAILABLE,
            },
          });
        } catch (err: any) {
          if (err.code === 'P2002') {
            if (cleanMobile) {
              existingDriver = await this.prisma.driver.findFirst({
                where: { tenantId: customer.tenantId, mobile: cleanMobile },
              });
            }
            if (!existingDriver) {
              const fallbackPhone = ('MANUAL-' + Date.now().toString().slice(-8) + Math.floor(1000 + Math.random() * 9000)).slice(0, 20);
              const fallbackLic = ('MANUAL-' + Date.now().toString().slice(-8) + Math.floor(1000 + Math.random() * 9000)).slice(0, 50);
              existingDriver = await this.prisma.driver.create({
                data: {
                  tenantId: customer.tenantId,
                  name: dto.manualDriverName || 'Manual Driver',
                  mobile: fallbackPhone,
                  licenseNumber: fallbackLic,
                  licenseExpiry: new Date(Date.now() + 365 * 24 * 3600 * 1000),
                  address: 'Vendor / Ad-hoc Cab Driver',
                  emergencyContact: fallbackPhone,
                  status: DriverStatus.AVAILABLE,
                },
              });
            }
          } else {
            throw err;
          }
        }
      }
      targetDriverId = existingDriver.id;
    }

    if (!targetVehicleId && dto.manualVehicleNumber) {
      const vNum = dto.manualVehicleNumber.trim().toUpperCase();
      let existingVehicle = await this.prisma.vehicle.findFirst({
        where: { tenantId: customer.tenantId, vehicleNumber: vNum },
      });
      if (!existingVehicle) {
        const vType =
          dto.manualVehicleType || dto.vehicleTypeRequired || 'Sedan';
        existingVehicle = await this.prisma.vehicle.create({
          data: {
            tenantId: customer.tenantId,
            vehicleNumber: vNum,
            vehicleType: vType,
            model: vType,
            seatingCapacity: 4,
            registrationDate: new Date(),
            insuranceExpiry: new Date(Date.now() + 365 * 24 * 3600 * 1000),
            fitnessExpiry: new Date(Date.now() + 365 * 24 * 3600 * 1000),
            permitExpiry: new Date(Date.now() + 365 * 24 * 3600 * 1000),
            status: VehicleStatus.AVAILABLE,
          },
        });
      }
      targetVehicleId = existingVehicle.id;
    }

    // If driver and vehicle resolved, assign automatically
    if (targetDriverId && targetVehicleId) {
      const driver = await this.prisma.driver.findUnique({
        where: { id: targetDriverId },
      });
      if (!driver) throw new NotFoundException('Driver not found');

      const vehicle = await this.prisma.vehicle.findUnique({
        where: { id: targetVehicleId },
      });
      if (!vehicle) throw new NotFoundException('Vehicle not found');

      return this.prisma.$transaction(async (tx) => {
        const booking = await tx.booking.create({
          data: {
            tenantId: customer.tenantId,
            bookingNumber,
            customerId: dto.customerId,
            pickupLocation: dto.pickupLocation,
            dropLocation: dto.dropLocation,
            pickupDate: pickupDateObj,
            pickupTime: dto.pickupTime,
            tripType: dto.tripType,
            vehicleTypeRequired: dto.vehicleTypeRequired,
            status: BookingStatus.ASSIGNED,
            employeeId: dto.employeeId,
            guestName: dto.guestName,
            guestSalutation: dto.guestSalutation,
            bookingBy: dto.bookingBy,
            remarks: dto.remarks,
          } as any,
        });

        await tx.driver.update({
          where: { id: targetDriverId },
          data: { status: DriverStatus.ON_TRIP },
        });

        await tx.vehicle.update({
          where: { id: targetVehicleId },
          data: { status: VehicleStatus.ON_TRIP },
        });

        await tx.assignment.create({
          data: {
            tenantId: customer.tenantId,
            bookingId: booking.id,
            vehicleId: targetVehicleId,
            driverId: targetDriverId,
            status: AssignmentStatus.ACTIVE,
          } as any,
        });

        // Duty slip reporting time
        const repTimeDate = new Date(pickupDateObj);
        if (dto.pickupTime) {
          const parts = dto.pickupTime.split(':');
          if (parts.length >= 2) {
            const hh = parseInt(parts[0], 10);
            const mm = parseInt(parts[1], 10);
            if (!isNaN(hh) && !isNaN(mm)) repTimeDate.setHours(hh, mm, 0, 0);
          }
        }

        const countSlips = await tx.dutySlip.count();
        let dutySlipNumber = '';
        let isUniqueSlip = false;
        let currentDsVal = countSlips + 1;
        while (!isUniqueSlip) {
          dutySlipNumber = String(currentDsVal);
          const existing = await tx.dutySlip.findFirst({
            where: { dutySlipNumber },
          });
          if (!existing) {
            isUniqueSlip = true;
          } else {
            currentDsVal++;
          }
        }

        await tx.dutySlip.create({
          data: {
            tenantId: customer.tenantId,
            dutySlipNumber,
            bookingId: booking.id,
            driverId: targetDriverId,
            vehicleId: targetVehicleId,
            reportingTime: repTimeDate,
            startKm: 0,
            status: DutySlipStatus.DRAFT,
            employeeId: dto.employeeId,
          } as any,
        });

        return tx.booking.findUnique({
          where: { id: booking.id },
          include: {
            customer: true,
            dutySlip: {
              select: { id: true, dutySlipNumber: true },
            },
            assignments: {
              where: { status: AssignmentStatus.ACTIVE },
              include: { driver: true, vehicle: true },
              take: 1,
              orderBy: { createdAt: 'desc' },
            },
          },
        });
      });
    }

    // Standard booking creation without immediate assignment
    return this.prisma.booking.create({
      data: {
        bookingNumber,
        customerId: dto.customerId,
        pickupLocation: dto.pickupLocation,
        dropLocation: dto.dropLocation,
        pickupDate: pickupDateObj,
        pickupTime: dto.pickupTime,
        tripType: dto.tripType,
        vehicleTypeRequired: dto.vehicleTypeRequired,
        status: dto.status ?? BookingStatus.PENDING,
        employeeId: dto.employeeId,
        guestName: dto.guestName,
        guestSalutation: dto.guestSalutation,
        bookingBy: dto.bookingBy,
        remarks: dto.remarks,
      } as any,
      include: {
        customer: true,
        dutySlip: {
          select: { id: true, dutySlipNumber: true },
        },
        assignments: {
          where: { status: AssignmentStatus.ACTIVE },
          include: { driver: true, vehicle: true },
          take: 1,
          orderBy: { createdAt: 'desc' },
        },
      },
    });
  }

  async findAll(query: {
    page?: number;
    limit?: number;
    search?: string;
    status?: BookingStatus;
    customerId?: string;
    withoutDutySlip?: boolean;
  }) {
    const page = Number(query.page) || 1;
    const limit = Math.min(Number(query.limit) || 10, 100);
    const skip = (page - 1) * limit;

    const where: any = {};

    if (query.status) {
      where.status = query.status;
    } else if (query.withoutDutySlip) {
      where.status = { not: BookingStatus.CANCELLED };
    }

    if (query.customerId) {
      where.customerId = query.customerId;
    }

    if (query.withoutDutySlip) {
      where.dutySlip = null;
    }

    if (query.search) {
      where.OR = [
        { bookingNumber: { contains: query.search, mode: 'insensitive' } },
        { pickupLocation: { contains: query.search, mode: 'insensitive' } },
        { dropLocation: { contains: query.search, mode: 'insensitive' } },
        {
          customer: {
            name: { contains: query.search, mode: 'insensitive' },
          },
        },
      ];
    }

    const [total, data] = await Promise.all([
      this.prisma.booking.count({ where }),
      this.prisma.booking.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          customer: true,
          dutySlip: {
            select: {
              id: true,
              dutySlipNumber: true,
              status: true,
              pricingSnapshot: true,
              trip: {
                select: {
                  id: true,
                  totalAmount: true,
                  invoiceItems: {
                    select: {
                      id: true,
                      invoiceId: true,
                      invoice: {
                        select: {
                          id: true,
                          invoiceNumber: true,
                          status: true,
                          paidAmount: true,
                          totalAmount: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          assignments: {
            where: { status: AssignmentStatus.ACTIVE },
            include: {
              driver: true,
              vehicle: true,
            },
            take: 1,
            orderBy: { createdAt: 'desc' },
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
    const booking = await this.prisma.booking.findUnique({
      where: { id },
      include: {
        customer: true,
        dutySlip: {
          select: {
            id: true,
            dutySlipNumber: true,
          },
        },
        assignments: {
          where: { status: AssignmentStatus.ACTIVE },
          include: {
            driver: true,
            vehicle: true,
          },
          take: 1,
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    return booking;
  }

  async update(id: string, dto: UpdateBookingDto) {
    const booking = await this.findOne(id);

    if (dto.customerId) {
      const customer = await this.prisma.customer.findUnique({
        where: { id: dto.customerId },
      });
      if (!customer) {
        throw new NotFoundException('Customer not found');
      }
    }

    let targetDriverId = dto.driverId;
    let targetVehicleId = dto.vehicleId;

    if (!targetDriverId && (dto.manualDriverName || dto.manualDriverMobile)) {
      const cleanMobile = dto.manualDriverMobile?.trim();
      let existingDriver: any = null;
      if (cleanMobile) {
        existingDriver = await this.prisma.driver.findFirst({
          where: { tenantId: booking.tenantId, mobile: cleanMobile },
        });
      }
      if (!existingDriver && dto.manualDriverName?.trim()) {
        existingDriver = await this.prisma.driver.findFirst({
          where: { tenantId: booking.tenantId, name: dto.manualDriverName.trim() },
        });
      }
      if (!existingDriver) {
        const mobile =
          cleanMobile ||
          ('MANUAL-' + Date.now().toString().slice(-8) + Math.floor(100 + Math.random() * 900)).slice(0, 20);
        const licNum =
          ('MANUAL-' + Date.now().toString().slice(-8) + Math.floor(100 + Math.random() * 900)).slice(0, 50);
        try {
          existingDriver = await this.prisma.driver.create({
            data: {
              tenantId: booking.tenantId,
              name: dto.manualDriverName || 'Manual Driver',
              mobile,
              licenseNumber: licNum,
              licenseExpiry: new Date(Date.now() + 365 * 24 * 3600 * 1000),
              address: 'Vendor / Ad-hoc Cab Driver',
              emergencyContact: mobile,
              status: DriverStatus.AVAILABLE,
            },
          });
        } catch (err: any) {
          if (err.code === 'P2002') {
            if (cleanMobile) {
              existingDriver = await this.prisma.driver.findFirst({
                where: { tenantId: booking.tenantId, mobile: cleanMobile },
              });
            }
            if (!existingDriver) {
              const fallbackPhone = ('MANUAL-' + Date.now().toString().slice(-8) + Math.floor(1000 + Math.random() * 9000)).slice(0, 20);
              const fallbackLic = ('MANUAL-' + Date.now().toString().slice(-8) + Math.floor(1000 + Math.random() * 9000)).slice(0, 50);
              existingDriver = await this.prisma.driver.create({
                data: {
                  tenantId: booking.tenantId,
                  name: dto.manualDriverName || 'Manual Driver',
                  mobile: fallbackPhone,
                  licenseNumber: fallbackLic,
                  licenseExpiry: new Date(Date.now() + 365 * 24 * 3600 * 1000),
                  address: 'Vendor / Ad-hoc Cab Driver',
                  emergencyContact: fallbackPhone,
                  status: DriverStatus.AVAILABLE,
                },
              });
            }
          } else {
            throw err;
          }
        }
      }
      targetDriverId = existingDriver.id;
    }

    if (!targetVehicleId && dto.manualVehicleNumber) {
      const vNum = dto.manualVehicleNumber.trim().toUpperCase();
      let existingVehicle = await this.prisma.vehicle.findFirst({
        where: { tenantId: booking.tenantId, vehicleNumber: vNum },
      });
      if (!existingVehicle) {
        const vType =
          dto.manualVehicleType ||
          dto.vehicleTypeRequired ||
          booking.vehicleTypeRequired ||
          'Sedan';
        existingVehicle = await this.prisma.vehicle.create({
          data: {
            tenantId: booking.tenantId,
            vehicleNumber: vNum,
            vehicleType: vType,
            model: vType,
            seatingCapacity: 4,
            registrationDate: new Date(),
            insuranceExpiry: new Date(Date.now() + 365 * 24 * 3600 * 1000),
            fitnessExpiry: new Date(Date.now() + 365 * 24 * 3600 * 1000),
            permitExpiry: new Date(Date.now() + 365 * 24 * 3600 * 1000),
            status: VehicleStatus.AVAILABLE,
          },
        });
      }
      targetVehicleId = existingVehicle.id;
    }

    if (targetDriverId && targetVehicleId) {
      // Validate driver & vehicle
      const driver = await this.prisma.driver.findUnique({
        where: { id: targetDriverId },
      });
      if (!driver) throw new NotFoundException('Driver not found');
      const vehicle = await this.prisma.vehicle.findUnique({
        where: { id: targetVehicleId },
      });
      if (!vehicle) throw new NotFoundException('Vehicle not found');

      return this.prisma.$transaction(async (tx) => {
        // Revert previous active assignment resources if any
        const existingAssignment = await tx.assignment.findFirst({
          where: { bookingId: id, status: AssignmentStatus.ACTIVE },
        });

        if (existingAssignment) {
          if (existingAssignment.driverId !== targetDriverId) {
            await tx.driver.update({
              where: { id: existingAssignment.driverId },
              data: { status: DriverStatus.AVAILABLE },
            });
          }
          if (existingAssignment.vehicleId !== targetVehicleId) {
            await tx.vehicle.update({
              where: { id: existingAssignment.vehicleId },
              data: { status: VehicleStatus.AVAILABLE },
            });
          }
          await tx.assignment.delete({ where: { id: existingAssignment.id } });
        }

        await tx.driver.update({
          where: { id: targetDriverId },
          data: { status: DriverStatus.ON_TRIP },
        });

        await tx.vehicle.update({
          where: { id: targetVehicleId },
          data: { status: VehicleStatus.ON_TRIP },
        });

        await tx.assignment.create({
          data: {
            tenantId: booking.tenantId,
            bookingId: id,
            vehicleId: targetVehicleId,
            driverId: targetDriverId,
            status: AssignmentStatus.ACTIVE,
          } as any,
        });

        // Duty Slip update or create
        const pickupDateObj = dto.pickupDate
          ? new Date(dto.pickupDate)
          : booking.pickupDate;
        const pickupTimeStr = dto.pickupTime || booking.pickupTime;
        const repTimeDate = new Date(pickupDateObj);
        if (pickupTimeStr) {
          const parts = pickupTimeStr.split(':');
          if (parts.length >= 2) {
            const hh = parseInt(parts[0], 10);
            const mm = parseInt(parts[1], 10);
            if (!isNaN(hh) && !isNaN(mm)) repTimeDate.setHours(hh, mm, 0, 0);
          }
        }

        if (booking.dutySlip) {
          await tx.dutySlip.update({
            where: { id: booking.dutySlip.id },
            data: {
              driverId: targetDriverId,
              vehicleId: targetVehicleId,
              reportingTime: repTimeDate,
            },
          });
        } else {
          const countSlips = await tx.dutySlip.count();
          const dutySlipNumber = String(countSlips + 1);
          await tx.dutySlip.create({
            data: {
              tenantId: booking.tenantId,
              dutySlipNumber,
              bookingId: id,
              driverId: targetDriverId,
              vehicleId: targetVehicleId,
              reportingTime: repTimeDate,
              startKm: 0,
              status: DutySlipStatus.DRAFT,
              employeeId: dto.employeeId || booking.employeeId,
            } as any,
          });
        }

        return tx.booking.update({
          where: { id },
          data: {
            customerId: dto.customerId,
            pickupLocation: dto.pickupLocation,
            dropLocation: dto.dropLocation,
            pickupDate: dto.pickupDate ? new Date(dto.pickupDate) : undefined,
            pickupTime: dto.pickupTime,
            tripType: dto.tripType,
            vehicleTypeRequired: dto.vehicleTypeRequired,
            status: BookingStatus.ASSIGNED,
            employeeId: dto.employeeId,
            guestName: dto.guestName,
            guestSalutation: dto.guestSalutation,
            bookingBy: dto.bookingBy,
            remarks: dto.remarks,
          },
          include: {
            customer: true,
            dutySlip: {
              select: { id: true, dutySlipNumber: true },
            },
            assignments: {
              where: { status: AssignmentStatus.ACTIVE },
              include: { driver: true, vehicle: true },
              take: 1,
              orderBy: { createdAt: 'desc' },
            },
          },
        });
      });
    }

    return this.prisma.booking.update({
      where: { id },
      data: {
        customerId: dto.customerId,
        pickupLocation: dto.pickupLocation,
        dropLocation: dto.dropLocation,
        pickupDate: dto.pickupDate ? new Date(dto.pickupDate) : undefined,
        pickupTime: dto.pickupTime,
        tripType: dto.tripType,
        vehicleTypeRequired: dto.vehicleTypeRequired,
        status: dto.status,
        employeeId: dto.employeeId,
        guestName: dto.guestName,
        guestSalutation: dto.guestSalutation,
        bookingBy: dto.bookingBy,
        remarks: dto.remarks,
      },
      include: {
        customer: true,
        dutySlip: {
          select: { id: true, dutySlipNumber: true },
        },
        assignments: {
          where: { status: AssignmentStatus.ACTIVE },
          include: { driver: true, vehicle: true },
          take: 1,
          orderBy: { createdAt: 'desc' },
        },
      },
    });
  }

  async remove(id: string) {
    const booking = await this.prisma.booking.findUnique({
      where: { id },
      include: {
        assignments: true,
        dutySlip: {
          include: {
            trip: {
              include: {
                invoiceItems: true,
              },
            },
          },
        },
        trip: {
          include: {
            invoiceItems: true,
          },
        },
      },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    const trip = booking.trip || booking.dutySlip?.trip;
    if (trip?.invoiceItems && trip.invoiceItems.length > 0) {
      throw new BadRequestException(
        'Cannot delete booking that is associated with an invoice.',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      // 1. Delete associated Trip if exists and unbilled
      if (trip) {
        await tx.trip.delete({
          where: { id: trip.id },
        });
      }

      // 2. Delete associated Duty Slip if exists
      if (booking.dutySlip) {
        await tx.dutySlip.delete({
          where: { id: booking.dutySlip.id },
        });
      }

      // 3. Collect assigned driver and vehicle IDs
      const driverIds = Array.from(
        new Set(booking.assignments.map((a) => a.driverId).filter(Boolean)),
      );
      const vehicleIds = Array.from(
        new Set(booking.assignments.map((a) => a.vehicleId).filter(Boolean)),
      );

      // 4. Delete Assignments
      await tx.assignment.deleteMany({
        where: { bookingId: id },
      });

      // 5. Revert Drivers and Vehicles status to AVAILABLE if no active assignments remain
      for (const dId of driverIds) {
        const activeCount = await tx.assignment.count({
          where: { driverId: dId, status: AssignmentStatus.ACTIVE },
        });
        if (activeCount === 0) {
          await tx.driver.update({
            where: { id: dId },
            data: { status: DriverStatus.AVAILABLE },
          });
        }
      }

      for (const vId of vehicleIds) {
        const activeCount = await tx.assignment.count({
          where: { vehicleId: vId, status: AssignmentStatus.ACTIVE },
        });
        if (activeCount === 0) {
          await tx.vehicle.update({
            where: { id: vId },
            data: { status: VehicleStatus.AVAILABLE },
          });
        }
      }

      // 6. Delete Booking
      return tx.booking.delete({
        where: { id },
      });
    });
  }

  async cancel(id: string, dto: CancelBookingDto = {}) {
    const booking = await this.prisma.booking.findUnique({
      where: { id },
      include: {
        customer: true,
        assignments: true,
        dutySlip: {
          include: {
            trip: {
              include: {
                invoiceItems: {
                  include: {
                    invoice: {
                      include: {
                        items: {
                          include: {
                            trip: { include: { dutySlip: true } },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        trip: {
          include: {
            invoiceItems: {
              include: {
                invoice: {
                  include: {
                    items: {
                      include: {
                        trip: { include: { dutySlip: true } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!booking) {
      throw new NotFoundException('Booking not found');
    }

    if (booking.status === BookingStatus.CANCELLED) {
      throw new BadRequestException('This booking is already cancelled.');
    }

    const action =
      dto.dutySlipAction || BookingDutySlipAction.OPEN_FOR_REBOOKING;
    const dutySlip = booking.dutySlip;
    const trip = booking.trip || dutySlip?.trip || null;
    const existingInvoiceItem = trip?.invoiceItems?.[0] || null;
    const sourceInvoice = existingInvoiceItem?.invoice || null;
    const nowIso = new Date().toISOString();

    if (action === BookingDutySlipAction.MOVE_TO_INVOICE) {
      if (!trip) {
        throw new BadRequestException(
          'This booking does not have a closed trip/duty slip to add to another bill.',
        );
      }
      if (!dto.targetInvoiceId) {
        throw new BadRequestException(
          'Please select a target bill to move the duty slip into.',
        );
      }
    }

    if (
      dto.cancelEntireBill &&
      sourceInvoice &&
      sourceInvoice.status === InvoiceStatus.PAID
    ) {
      throw new BadRequestException(
        'Cannot cancel a fully paid bill directly. Please process a refund or un-mark payment first.',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      // Pre-validate optional transfer target booking (same tenant, no duty slip)
      let targetBooking: any = null;
      if (
        action === BookingDutySlipAction.OPEN_FOR_REBOOKING &&
        dto.targetBookingId
      ) {
        targetBooking = await tx.booking.findFirst({
          where: { id: dto.targetBookingId, tenantId: booking.tenantId },
          include: { dutySlip: true },
        });
        if (!targetBooking) {
          throw new NotFoundException('Target booking not found.');
        }
        if (targetBooking.id === booking.id) {
          throw new BadRequestException(
            'Target booking must be different from the cancelled booking.',
          );
        }
        if (targetBooking.status === BookingStatus.CANCELLED) {
          throw new BadRequestException(
            'Cannot transfer duty slip to a cancelled booking.',
          );
        }
        if (targetBooking.dutySlip) {
          throw new ConflictException(
            `Booking ${targetBooking.bookingNumber} already has a duty slip (${targetBooking.dutySlip.dutySlipNumber}).`,
          );
        }
      }

      // Pre-validate target invoice when moving duty slip to another bill
      let targetInvoice: any = null;
      if (action === BookingDutySlipAction.MOVE_TO_INVOICE) {
        targetInvoice = await tx.invoice.findFirst({
          where: { id: dto.targetInvoiceId, tenantId: booking.tenantId },
        });
        if (!targetInvoice) {
          throw new NotFoundException('Target bill not found.');
        }
        if (targetInvoice.customerId !== booking.customerId) {
          throw new BadRequestException(
            'Target bill must belong to the same customer.',
          );
        }
        if (
          targetInvoice.status === InvoiceStatus.CANCELLED ||
          targetInvoice.status === InvoiceStatus.VOID
        ) {
          throw new BadRequestException(
            'Cannot move duty slip into a cancelled or void bill.',
          );
        }
        if (sourceInvoice && targetInvoice.id === sourceInvoice.id) {
          throw new BadRequestException(
            'Target bill must be different from the current bill.',
          );
        }
      }

      // Handle invoice item / bill side effects when cancelling
      if (sourceInvoice && existingInvoiceItem) {
        if (
          dto.cancelEntireBill &&
          action !== BookingDutySlipAction.MOVE_TO_INVOICE
        ) {
          // Cancel the entire linked invoice and update state on all its duty slips
          const otherBillingState =
            action === BookingDutySlipAction.MARK_BILLED_AND_CANCEL
              ? 'BILLED_CLOSED'
              : 'OPEN_FOR_REBILL';

          for (const item of sourceInvoice.items) {
            const ds = item.trip?.dutySlip;
            if (!ds) continue;
            await tx.dutySlip.update({
              where: { id: ds.id },
              data: {
                pricingSnapshot: mergePricingSnapshot(ds.pricingSnapshot, {
                  billingState: otherBillingState,
                  billedWithoutActiveInvoice:
                    otherBillingState === 'BILLED_CLOSED',
                  cancelledInvoiceId: sourceInvoice.id,
                  cancelledInvoiceNumber: sourceInvoice.invoiceNumber,
                  cancelledFromBookingNumber: booking.bookingNumber,
                  cancelledAt: nowIso,
                  ...(dto.reason ? { cancelReason: dto.reason } : {}),
                }),
              },
            });
          }

          await tx.invoiceItem.deleteMany({
            where: { invoiceId: sourceInvoice.id },
          });
          await tx.invoice.update({
            where: { id: sourceInvoice.id },
            data: {
              status: InvoiceStatus.CANCELLED,
              baseFare: 0,
              extraKmCharges: 0,
              extraHourCharges: 0,
              toll: 0,
              parking: 0,
              stateTax: 0,
              mcd: 0,
              nightCharges: 0,
              miscCharges: 0,
              subtotal: 0,
              cgstAmount: 0,
              sgstAmount: 0,
              igstAmount: 0,
              totalTax: 0,
              totalAmount: 0,
              dueAmount: 0,
            },
          });
        } else {
          // Remove only this trip's line item from source invoice
          await tx.invoiceItem.delete({
            where: { id: existingInvoiceItem.id },
          });

          const remainingItemsCount = await tx.invoiceItem.count({
            where: { invoiceId: sourceInvoice.id },
          });

          if (
            remainingItemsCount === 0 &&
            (dto.cancelEntireBill ||
              (sourceInvoice.status !== InvoiceStatus.PAID &&
                Number(sourceInvoice.paidAmount || 0) === 0))
          ) {
            await tx.invoice.update({
              where: { id: sourceInvoice.id },
              data: {
                status: InvoiceStatus.CANCELLED,
                baseFare: 0,
                extraKmCharges: 0,
                extraHourCharges: 0,
                toll: 0,
                parking: 0,
                stateTax: 0,
                mcd: 0,
                nightCharges: 0,
                miscCharges: 0,
                subtotal: 0,
                cgstAmount: 0,
                sgstAmount: 0,
                igstAmount: 0,
                totalTax: 0,
                totalAmount: 0,
                dueAmount: 0,
              },
            });
          } else {
            await recalculateInvoiceInTx(tx, sourceInvoice.id);
          }
        }
      }

      // If moving to another bill, attach the trip item to targetInvoice & recalculate
      if (action === BookingDutySlipAction.MOVE_TO_INVOICE && trip && targetInvoice) {
        const tripSubtotal =
          Number(trip.baseFareCharged || 0) +
          Number(trip.extraKmCharged || 0) +
          Number(trip.toll || 0) +
          Number(trip.parking || 0) +
          Number(trip.stateTaxCharged || 0) +
          Number(trip.mcdCharged || 0) +
          Number(trip.nightChargesCharged || 0) +
          Number(trip.extraHoursCharged || 0) +
          Number(trip.driverAllowance || 0) +
          Number(trip.miscChargesCharged || trip.extraCharges || 0);

        const description = `Duty Slip: ${dutySlip?.dutySlipNumber || '—'}, Route: ${booking.pickupLocation} to ${booking.dropLocation}`;

        await tx.invoiceItem.create({
          data: {
            tenantId: booking.tenantId,
            invoiceId: targetInvoice.id,
            tripId: trip.id,
            description,
            amount: tripSubtotal,
          },
        });
        await recalculateInvoiceInTx(tx, targetInvoice.id);
      }

      // Update Duty Slip state according to chosen option
      if (dutySlip) {
        if (action === BookingDutySlipAction.MARK_BILLED_AND_CANCEL) {
          await tx.dutySlip.update({
            where: { id: dutySlip.id },
            data: {
              status: DutySlipStatus.CLOSED,
              pricingSnapshot: mergePricingSnapshot(dutySlip.pricingSnapshot, {
                billingState: 'BILLED_CLOSED',
                bookingState: 'CANCELLED_BILLED',
                billedWithoutActiveInvoice: true,
                cancelledFromBookingNumber: booking.bookingNumber,
                cancelledInvoiceId: sourceInvoice?.id || null,
                cancelledInvoiceNumber: sourceInvoice?.invoiceNumber || null,
                cancelledAt: nowIso,
                ...(dto.reason ? { cancelReason: dto.reason } : {}),
              }),
            },
          });
        } else if (action === BookingDutySlipAction.MOVE_TO_INVOICE) {
          await tx.dutySlip.update({
            where: { id: dutySlip.id },
            data: {
              status: DutySlipStatus.CLOSED,
              pricingSnapshot: mergePricingSnapshot(dutySlip.pricingSnapshot, {
                billingState: 'INVOICED',
                bookingState: 'MOVED_TO_BILL',
                billedWithoutActiveInvoice: false,
                movedFromBookingNumber: booking.bookingNumber,
                movedToInvoiceId: targetInvoice?.id || null,
                movedToInvoiceNumber: targetInvoice?.invoiceNumber || null,
                movedAt: nowIso,
                ...(dto.reason ? { cancelReason: dto.reason } : {}),
              }),
            },
          });
        } else if (targetBooking) {
          // Transfer duty slip (and trip if any) directly to target booking
          await tx.dutySlip.update({
            where: { id: dutySlip.id },
            data: {
              bookingId: targetBooking.id,
              status: trip ? DutySlipStatus.CLOSED : DutySlipStatus.DRAFT,
              pricingSnapshot: mergePricingSnapshot(dutySlip.pricingSnapshot, {
                billingState: trip ? 'OPEN_FOR_REBILL' : 'OPEN_FOR_REBOOKING',
                bookingState: 'TRANSFERRED_TO_BOOKING',
                billedWithoutActiveInvoice: false,
                previousBookingNumber: booking.bookingNumber,
                transferredToBookingNumber: targetBooking.bookingNumber,
                transferredAt: nowIso,
              }),
            },
          });
          if (trip) {
            await tx.trip.update({
              where: { id: trip.id },
              data: { bookingId: targetBooking.id },
            });
          }
          await tx.assignment.updateMany({
            where: { bookingId: id, status: AssignmentStatus.ACTIVE },
            data: { bookingId: targetBooking.id },
          });
          await tx.booking.update({
            where: { id: targetBooking.id },
            data: { status: BookingStatus.ASSIGNED },
          });
        } else {
          // Re-open duty slip for future booking / re-billing
          await tx.dutySlip.update({
            where: { id: dutySlip.id },
            data: {
              status: trip ? DutySlipStatus.CLOSED : DutySlipStatus.DRAFT,
              pricingSnapshot: mergePricingSnapshot(dutySlip.pricingSnapshot, {
                billingState: trip ? 'OPEN_FOR_REBILL' : 'OPEN_FOR_REBOOKING',
                bookingState: 'OPEN_FOR_REBOOKING',
                billedWithoutActiveInvoice: false,
                cancelledFromBookingNumber: booking.bookingNumber,
                cancelledAt: nowIso,
                ...(dto.reason ? { cancelReason: dto.reason } : {}),
              }),
            },
          });
        }
      }

      // If duty slip was NOT transferred to a target booking, cancel assignments & release driver/vehicle
      if (!targetBooking) {
        const driverIds = Array.from(
          new Set(booking.assignments.map((a) => a.driverId).filter(Boolean)),
        );
        const vehicleIds = Array.from(
          new Set(booking.assignments.map((a) => a.vehicleId).filter(Boolean)),
        );

        await tx.assignment.updateMany({
          where: { bookingId: id, status: AssignmentStatus.ACTIVE },
          data: { status: AssignmentStatus.CANCELLED },
        });

        for (const dId of driverIds) {
          const activeCount = await tx.assignment.count({
            where: { driverId: dId, status: AssignmentStatus.ACTIVE },
          });
          if (activeCount === 0) {
            await tx.driver.update({
              where: { id: dId },
              data: { status: DriverStatus.AVAILABLE },
            });
          }
        }

        for (const vId of vehicleIds) {
          const activeCount = await tx.assignment.count({
            where: { vehicleId: vId, status: AssignmentStatus.ACTIVE },
          });
          if (activeCount === 0) {
            await tx.vehicle.update({
              where: { id: vId },
              data: { status: VehicleStatus.AVAILABLE },
            });
          }
        }
      }

      const remarksNote = dto.reason?.trim()
        ? `${booking.remarks ? booking.remarks + '\n' : ''}[Cancelled: ${dto.reason.trim()}]`
        : booking.remarks;

      const updatedBooking = await tx.booking.update({
        where: { id },
        data: {
          status: BookingStatus.CANCELLED,
          remarks: remarksNote,
        },
        include: {
          customer: true,
          dutySlip: {
            select: {
              id: true,
              dutySlipNumber: true,
              status: true,
              pricingSnapshot: true,
            },
          },
        },
      });

      return {
        booking: updatedBooking,
        action,
        transferredToBookingNumber: targetBooking?.bookingNumber || null,
        movedToInvoiceNumber: targetInvoice?.invoiceNumber || null,
      };
    });
  }
}
