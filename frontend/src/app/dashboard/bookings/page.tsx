'use strict';
'use client';

import React, { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { useRouter } from 'next/navigation';
import api from '@/lib/api';
import DatePicker from '@/components/DatePicker';
import PaginationBar from '@/components/ui/PaginationBar';
import TableSkeleton from '@/components/ui/TableSkeleton';
import { useToast } from '@/components/ui/ToastProvider';

interface Customer {
  id: string;
  name: string;
  companyName: string | null;
  type: 'CORPORATE' | 'INDIVIDUAL';
}

interface Driver {
  id: string;
  name: string;
  mobile: string;
  status: string;
}

interface Vehicle {
  id: string;
  vehicleNumber: string;
  vehicleType: string;
  model: string;
  status: string;
}

interface Booking {
  id: string;
  bookingNumber: string;
  customerId: string;
  pickupLocation: string;
  dropLocation: string;
  pickupDate: string;
  pickupTime: string;
  tripType: 'LOCAL' | 'AIRPORT_TRANSFER' | 'OUTSTATION' | 'HOURLY_RENTAL';
  vehicleTypeRequired: string;
  status: 'PENDING' | 'ASSIGNED' | 'STARTED' | 'COMPLETED' | 'CANCELLED';
  employeeId?: string;
  customer: Customer;
  guestName?: string;
  guestSalutation?: string;
  bookingBy?: string;
  remarks?: string;
  dutySlip?: {
    id: string;
    dutySlipNumber: string;
    status?: string;
    pricingSnapshot?: {
      billingState?: string;
      billedWithoutActiveInvoice?: boolean;
      movedToInvoiceNumber?: string;
      cancelledInvoiceNumber?: string;
    } | null;
    trip?: {
      id: string;
      totalAmount?: number | string;
      invoiceItems?: Array<{
        id: string;
        invoiceId: string;
        invoice?: {
          id: string;
          invoiceNumber: string;
          status: string;
          paidAmount?: number | string;
          totalAmount?: number | string;
        };
      }>;
    } | null;
  } | null;
  assignments?: Array<{
    id: string;
    driverId: string;
    vehicleId: string;
    driver?: Driver;
    vehicle?: Vehicle;
  }>;
}

const formatTimeTo24h = (timeStr: string | null | undefined): string => {
  if (!timeStr) return 'N/A';
  const parts = timeStr.trim().split(':');
  if (parts.length >= 2) {
    let hh = parseInt(parts[0], 10);
    const mm = parts[1].substring(0, 2);
    const lower = timeStr.toLowerCase();
    if (lower.includes('pm') && hh < 12) hh += 12;
    if (lower.includes('am') && hh === 12) hh = 0;
    return `${String(hh).padStart(2, '0')}:${mm}`;
  }
  return timeStr;
};

const handleDateChange = (val: string): string => {
  const clean = val.replace(/\D/g, '').slice(0, 8);
  if (clean.length >= 5) {
    return `${clean.slice(0, 2)}/${clean.slice(2, 4)}/${clean.slice(4)}`;
  }
  if (clean.length >= 3) {
    return `${clean.slice(0, 2)}/${clean.slice(2)}`;
  }
  return clean;
};

const handleTimeChange = (val: string): string => {
  const clean = val.replace(/\D/g, '').slice(0, 4);
  if (clean.length >= 3) {
    return `${clean.slice(0, 2)}:${clean.slice(2)}`;
  }
  return clean;
};

const dateToApi = (d: string): string => {
  if (!d) return '';
  const parts = d.split('/');
  if (parts.length === 3) {
    return `${parts[2]}-${parts[1]}-${parts[0]}`;
  }
  return d;
};

const dateToDisplay = (d: string): string => {
  if (!d) return '';
  const clean = d.split('T')[0];
  const parts = clean.split('-');
  if (parts.length === 3) {
    return `${parts[2]}/${parts[1]}/${parts[0]}`;
  }
  return d;
};

interface AuthUser {
  role: string;
}

interface VehicleCategory {
  id: string;
  name: string;
}

interface CustomerRateCard {
  fullKm?: number | string;
  minKm?: number | string;
  includedKm?: number | string;
  fullHr?: number | string;
  minHr?: number | string;
  fullDayRate?: number | string;
  halfDayRate?: number | string;
  extraKmRate?: number | string;
  extraHourRate?: number | string;
  outstationRatePerKm?: number | string;
  vehicleCategory?: {
    name?: string;
  };
}

const BOOKING_TRIP_TYPES: Booking['tripType'][] = [
  'LOCAL',
  'AIRPORT_TRANSFER',
  'OUTSTATION',
  'HOURLY_RENTAL',
];
const BOOKING_STATUSES: Booking['status'][] = [
  'PENDING',
  'ASSIGNED',
  'STARTED',
  'COMPLETED',
  'CANCELLED',
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const isVehicleCategory = (value: unknown): value is VehicleCategory =>
  isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string';

const getVehicleCategories = (value: unknown): VehicleCategory[] =>
  Array.isArray(value) ? value.filter(isVehicleCategory) : [];

const isAuthUser = (value: unknown): value is AuthUser =>
  isRecord(value) && typeof value.role === 'string';

const readAuthUser = (snapshot: string | null): AuthUser | null => {
  if (!snapshot) return null;
  try {
    const value: unknown = JSON.parse(snapshot);
    return isAuthUser(value) ? value : null;
  } catch {
    return null;
  }
};

const getVehicleCategoryNames = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return value.flatMap((category: unknown) =>
    isRecord(category) && typeof category.name === 'string' ? [category.name] : [],
  );
};

const isCustomerRateCard = (value: unknown): value is CustomerRateCard =>
  isRecord(value) &&
  isRecord(value.vehicleCategory) &&
  typeof value.vehicleCategory.name === 'string';

const getCustomerRateCards = (value: unknown): CustomerRateCard[] =>
  Array.isArray(value) ? value.filter(isCustomerRateCard) : [];

const subscribeToUser = (callback: () => void) => {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener('storage', callback);
  return () => window.removeEventListener('storage', callback);
};

const getUserSnapshot = () =>
  typeof window === 'undefined' ? null : window.localStorage.getItem('user');

const getServerUserSnapshot = () => null;

const getErrorMessage = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback;

interface EligibleInvoiceOption {
  id: string;
  invoiceNumber: string;
  status: string;
  totalAmount: number | string;
  dueAmount: number | string;
  invoiceDate: string;
}

export default function BookingsPage() {
  const router = useRouter();
  const { notify } = useToast();
  const userSnapshot = useSyncExternalStore(
    subscribeToUser,
    getUserSnapshot,
    getServerUserSnapshot,
  );
  const user = readAuthUser(userSnapshot);
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [categories, setCategories] = useState<VehicleCategory[]>([]);
  const [allDrivers, setAllDrivers] = useState<Driver[]>([]);
  const [allVehicles, setAllVehicles] = useState<Vehicle[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Search & Filter state
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [filterStatus, setFilterStatus] = useState<string>('ALL');
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(10);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false);

  // Cancel Booking modal state
  const [cancellingBooking, setCancellingBooking] = useState<Booking | null>(null);
  const [cancelAction, setCancelAction] = useState<'OPEN_FOR_REBOOKING' | 'MARK_BILLED_AND_CANCEL' | 'MOVE_TO_INVOICE'>('OPEN_FOR_REBOOKING');
  const [cancelEntireBill, setCancelEntireBill] = useState(false);
  const [cancelTargetBookingId, setCancelTargetBookingId] = useState('');
  const [cancelTargetInvoiceId, setCancelTargetInvoiceId] = useState('');
  const [cancelReason, setCancelReason] = useState('');
  const [cancelLoadingOptions, setCancelLoadingOptions] = useState(false);
  const [cancelSubmitting, setCancelSubmitting] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [transferBookings, setTransferBookings] = useState<Booking[]>([]);
  const [eligibleInvoices, setEligibleInvoices] = useState<EligibleInvoiceOption[]>([]);

  // Modal / Form state
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  // Drawer / Assigning Form State
  const [selectedBookingForAssign, setSelectedBookingForAssign] = useState<Booking | null>(null);
  const [availableDrivers, setAvailableDrivers] = useState<Driver[]>([]);
  const [availableVehicles, setAvailableVehicles] = useState<Vehicle[]>([]);
  const [loadingResources, setLoadingResources] = useState(false);
  const [isAssignDrawerOpen, setIsAssignDrawerOpen] = useState(false);
  
  // Selection & Manual Entry for Dispatch Drawer
  const [targetDriverId, setTargetDriverId] = useState('');
  const [targetVehicleId, setTargetVehicleId] = useState('');
  const [assignMode, setAssignMode] = useState<'REGISTERED' | 'MANUAL'>('REGISTERED');
  const [manualDriverName, setManualDriverName] = useState('');
  const [manualDriverMobile, setManualDriverMobile] = useState('');
  const [manualVehicleNumber, setManualVehicleNumber] = useState('');
  const [manualVehicleType, setManualVehicleType] = useState('Sedan');
  const [companyCarGroups, setCompanyCarGroups] = useState<string[]>([]);
  const [assigningSubmitting, setAssigningSubmitting] = useState(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);

  // Form inputs
  const [deletingBooking, setDeletingBooking] = useState<Booking | null>(null);
  const [isDeletingBooking, setIsDeletingBooking] = useState(false);
  const [formData, setFormData] = useState({
    customerId: '',
    pickupLocation: '',
    dropLocation: '',
    pickupDate: '',
    pickupTime: '',
    tripType: 'LOCAL' as 'LOCAL' | 'AIRPORT_TRANSFER' | 'OUTSTATION' | 'HOURLY_RENTAL',
    vehicleTypeRequired: '',
    status: 'PENDING' as 'PENDING' | 'ASSIGNED' | 'STARTED' | 'COMPLETED' | 'CANCELLED',
    employeeId: '',
    guestName: '',
    guestSalutation: 'Mr',
    bookingBy: '',
    remarks: '',
    driverId: '',
    vehicleId: '',
  });
  const [custRateCards, setCustRateCards] = useState<CustomerRateCard[]>([]);

  const fetchCustomerRates = async (custId: string) => {
    if (!custId) {
      setCustRateCards([]);
      return;
    }
    try {
      const fullCust = await api.request(`/customers/${custId}`);
      setCustRateCards(getCustomerRateCards(fullCust.rateCards));
    } catch (e) {
      setCustRateCards([]);
    }
  };

  const fetchCustomers = async () => {
    try {
      const res = await api.request('/customers?limit=100');
      setCustomers(res.data || []);
    } catch (err) {
      console.error('Failed to load customers list', err);
    }
  };

  const fetchCategories = async () => {
    try {
      const res = await api.request('/rate-management/categories');
      setCategories(getVehicleCategories(res));
    } catch (err) {
      console.error('Failed to load categories list', err);
    }
  };

  const fetchDriversAndVehicles = async () => {
    try {
      const [dRes, vRes] = await Promise.all([
        api.request('/drivers?limit=100'),
        api.request('/vehicles?limit=100'),
      ]);
      setAllDrivers(dRes.data || []);
      setAllVehicles(vRes.data || []);
    } catch (err) {
      console.error('Failed to load drivers/vehicles list', err);
    }
  };

  useEffect(() => {
    if (!api.getToken() || !userSnapshot) {
      router.push('/login');
    } else {
      void Promise.resolve().then(() => {
        fetchCustomers();
        fetchCategories();
        fetchDriversAndVehicles();
      });
    }
  }, [router, userSnapshot]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(search.trim());
      setPage(1);
    }, 280);
    return () => window.clearTimeout(timer);
  }, [search]);

  const buildBookingsUrl = useCallback(
    (targetPage: number, targetLimit: number, targetSearch: string, targetStatus: string) => {
      const params = new URLSearchParams({
        page: String(targetPage),
        limit: String(targetLimit),
      });
      if (targetSearch) params.set('search', targetSearch);
      if (targetStatus !== 'ALL') params.set('status', targetStatus);
      return `/bookings?${params.toString()}`;
    },
    [],
  );

  const fetchBookings = useCallback(async () => {
    setLoading(true);
    try {
      const url = buildBookingsUrl(page, limit, debouncedSearch, filterStatus);
      const res = await api.request(url);
      setBookings(res.data || []);
      setTotal(res.meta?.total ?? (res.data?.length || 0));
      const nextTotalPages = res.meta?.totalPages || 1;
      setTotalPages(nextTotalPages);
      setError(null);
      setHasLoadedOnce(true);

      // Prefetch next page for instant pagination feel
      if (page < nextTotalPages) {
        api.prefetch(buildBookingsUrl(page + 1, limit, debouncedSearch, filterStatus));
      }
    } catch (err) {
      setError(getErrorMessage(err, 'Failed to load bookings'));
    } finally {
      setLoading(false);
    }
  }, [buildBookingsUrl, page, limit, debouncedSearch, filterStatus]);

  const fetchCarGroups = async () => {
    try {
      const res = await api.request('/rate-management/categories');
      if (Array.isArray(res) && res.length > 0) {
        setCompanyCarGroups(getVehicleCategoryNames(res));
      }
    } catch (err) {
      console.error('Failed to load company car groups', err);
    }
  };

  useEffect(() => {
    if (!userSnapshot) return;
    const timer = window.setTimeout(() => {
      void fetchBookings();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [userSnapshot, fetchBookings]);

  useEffect(() => {
    if (!userSnapshot) return;
    const timer = window.setTimeout(() => {
      void fetchCarGroups();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [userSnapshot]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setDebouncedSearch(search.trim());
    setPage(1);
  };

  const handleOpenCancel = async (booking: Booking) => {
    setCancellingBooking(booking);
    setCancelAction('OPEN_FOR_REBOOKING');
    setCancelEntireBill(false);
    setCancelTargetBookingId('');
    setCancelTargetInvoiceId('');
    setCancelReason('');
    setCancelError(null);
    setTransferBookings([]);
    setEligibleInvoices([]);
    setCancelLoadingOptions(true);

    const activeInvoice = booking.dutySlip?.trip?.invoiceItems?.[0]?.invoice;
    try {
      const [bookingsRes, invoicesRes] = await Promise.all([
        api.request(`/bookings?withoutDutySlip=true&limit=50`),
        api.request(`/invoices?customerId=${booking.customerId}&excludeCancelled=true&limit=50`),
      ]);
      const otherBookings = (bookingsRes.data || []).filter(
        (b: Booking) => b.id !== booking.id && b.status !== 'CANCELLED',
      );
      const otherInvoices = (invoicesRes.data || []).filter(
        (inv: EligibleInvoiceOption) => inv.id !== activeInvoice?.id,
      );
      setTransferBookings(otherBookings);
      setEligibleInvoices(otherInvoices);
      if (otherInvoices.length > 0) {
        setCancelTargetInvoiceId(otherInvoices[0].id);
      }
    } catch (err) {
      console.error('Failed to fetch cancellation target options', err);
    } finally {
      setCancelLoadingOptions(false);
    }
  };

  const handleConfirmCancel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cancellingBooking) return;
    setCancelError(null);

    if (cancelAction === 'MOVE_TO_INVOICE' && !cancelTargetInvoiceId) {
      setCancelError('Please select another bill to move the duty slip into.');
      return;
    }

    setCancelSubmitting(true);
    try {
      const res = await api.request(`/bookings/${cancellingBooking.id}/cancel`, {
        method: 'PATCH',
        body: JSON.stringify({
          dutySlipAction: cancelAction,
          targetBookingId:
            cancelAction === 'OPEN_FOR_REBOOKING' && cancelTargetBookingId
              ? cancelTargetBookingId
              : undefined,
          targetInvoiceId:
            cancelAction === 'MOVE_TO_INVOICE' ? cancelTargetInvoiceId : undefined,
          cancelEntireBill:
            cancelAction !== 'MOVE_TO_INVOICE' ? cancelEntireBill : false,
          reason: cancelReason.trim() || undefined,
        }),
      });

      const title = `Booking #${cancellingBooking.bookingNumber} cancelled`;
      const description =
        cancelAction === 'MARK_BILLED_AND_CANCEL'
          ? 'Duty slip marked as Billed & Cancelled.'
          : cancelAction === 'MOVE_TO_INVOICE'
            ? `Duty slip moved to bill ${res.movedToInvoiceNumber || ''}.`
            : res.transferredToBookingNumber
              ? `Duty slip transferred to booking #${res.transferredToBookingNumber}.`
              : 'Duty slip kept open for rebooking.';

      notify({ title, description, variant: 'success' });
      setCancellingBooking(null);
      await fetchBookings();
    } catch (err) {
      const msg = getErrorMessage(err, 'Failed to cancel booking.');
      setCancelError(msg);
      notify({ title: 'Cancellation failed', description: msg, variant: 'error' });
    } finally {
      setCancelSubmitting(false);
    }
  };

  const handleOpenCreate = () => {
    setEditingId(null);
    const initialCustId = customers[0]?.id || '';
    setFormData({
      customerId: initialCustId,
      pickupLocation: '',
      dropLocation: '',
      pickupDate: '',
      pickupTime: '',
      tripType: 'LOCAL',
      vehicleTypeRequired: 'Sedan',
      status: 'PENDING',
      employeeId: '',
      guestName: '',
      guestSalutation: 'Mr',
      bookingBy: '',
      remarks: '',
      driverId: '',
      vehicleId: '',
    });
    if (initialCustId) {
      fetchCustomerRates(initialCustId);
    }
    setFormError(null);
    setIsFormOpen(true);
  };

  const handleOpenEdit = (booking: Booking) => {
    setEditingId(booking.id);
    const activeAssignment = booking.assignments?.[0];
    setFormData({
      customerId: booking.customerId,
      pickupLocation: booking.pickupLocation,
      dropLocation: booking.dropLocation,
      pickupDate: booking.pickupDate ? dateToDisplay(booking.pickupDate) : '',
      pickupTime: booking.pickupTime ? formatTimeTo24h(booking.pickupTime) : '',
      tripType: booking.tripType,
      vehicleTypeRequired: booking.vehicleTypeRequired,
      status: booking.status,
      employeeId: booking.employeeId || '',
      guestName: booking.guestName || '',
      guestSalutation: booking.guestSalutation || 'Mr',
      bookingBy: booking.bookingBy || '',
      remarks: booking.remarks || '',
      driverId: activeAssignment?.driverId || '',
      vehicleId: activeAssignment?.vehicleId || '',
    });
    if (booking.customerId) {
      fetchCustomerRates(booking.customerId);
    }
    setFormError(null);
    setIsFormOpen(true);
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!formData.customerId || !formData.pickupLocation || !formData.dropLocation || !formData.pickupDate || !formData.pickupTime || !formData.tripType || !formData.vehicleTypeRequired) {
      setFormError('All fields are required.');
      return;
    }

    const dateRegex = /^\d{2}\/\d{2}\/\d{4}$/;
    if (!dateRegex.test(formData.pickupDate)) {
      setFormError('Pickup Date must be in DD/MM/YYYY format.');
      return;
    }
    const timeRegex = /^([0-1]\d|2[0-3]):([0-5]\d)$/;
    if (!timeRegex.test(formData.pickupTime)) {
      setFormError('Pickup Time must be in 24 Hrs HH:mm format.');
      return;
    }

    const payload = {
      ...formData,
      guestName: formData.guestName || undefined,
      guestSalutation: formData.guestSalutation || undefined,
      bookingBy: formData.bookingBy || undefined,
      remarks: formData.remarks || undefined,
      driverId: formData.driverId || undefined,
      vehicleId: formData.vehicleId || undefined,
      pickupDate: dateToApi(formData.pickupDate),
    };

    setSubmitting(true);

    try {
      if (editingId) {
        await api.request(`/bookings/${editingId}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
      } else {
        await api.request('/bookings', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }

      setIsFormOpen(false);
      fetchBookings();
    } catch (err) {
      setFormError(getErrorMessage(err, 'Operation failed.'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (!confirm('Are you sure you want to delete this booking?')) return;
    try {
      await api.request(`/bookings/${id}`, { method: 'DELETE' });
      fetchBookings();
    } catch (err) {
      alert(getErrorMessage(err, 'Failed to delete booking.'));
    }
  };

  const handleOpenAssign = async (booking: Booking) => {
    setSelectedBookingForAssign(booking);
    setTargetDriverId('');
    setTargetVehicleId('');
    setAssignMode('REGISTERED');
    setManualDriverName('');
    setManualDriverMobile('');
    setManualVehicleNumber('');
    setManualVehicleType(booking.vehicleTypeRequired || 'Sedan');
    setDrawerError(null);
    setLoadingResources(true);
    setIsAssignDrawerOpen(true);

    try {
      const res = await api.request(`/assignments/available-resources?bookingId=${booking.id}`);
      setAvailableDrivers(res.drivers || []);
      setAvailableVehicles(res.vehicles || []);
      
      // Auto select first entries if available
      if (res.drivers?.length > 0) setTargetDriverId(res.drivers[0].id);
      if (res.vehicles?.length > 0) setTargetVehicleId(res.vehicles[0].id);
    } catch (err) {
      setDrawerError(getErrorMessage(err, 'Failed to load available resources.'));
    } finally {
      setLoadingResources(false);
    }
  };

  const handleAssignSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setDrawerError(null);

    if (assignMode === 'REGISTERED') {
      if (!selectedBookingForAssign || !targetDriverId || !targetVehicleId) {
        setDrawerError('Please select both a driver and a vehicle.');
        return;
      }
    } else {
      if (!manualDriverName || !manualVehicleNumber) {
        setDrawerError('Driver Name and Cab Number are required for manual assignment.');
        return;
      }
    }

    setAssigningSubmitting(true);
    try {
      const payload = assignMode === 'REGISTERED' ? {
        bookingId: selectedBookingForAssign!.id,
        driverId: targetDriverId,
        vehicleId: targetVehicleId,
      } : {
        bookingId: selectedBookingForAssign!.id,
        manualDriverName,
        manualDriverMobile,
        manualVehicleNumber,
        manualVehicleType,
      };

      await api.request('/assignments', {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      setIsAssignDrawerOpen(false);
      setSelectedBookingForAssign(null);
      fetchBookings();
    } catch (err) {
      setDrawerError(getErrorMessage(err, 'Assignment failed.'));
    } finally {
      setAssigningSubmitting(false);
    }
  };
  
  const downloadPdf = async (id: string, num: string) => {
    try {
      const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api/v1'}/duty-slips/${id}/pdf`, {
        headers: { Authorization: `Bearer ${api.getToken()}` },
      });
      if (!res.ok) throw new Error('PDF failed');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = `DS-${num}.pdf`;
      document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
    } catch (error) { alert(getErrorMessage(error, 'Failed to download duty slip.')); }
  };

  if (!user) return null;

  const canEdit = user.role !== 'BILLING_EXECUTIVE';

  // Find info of currently selected vehicle
  const selectedVehicleObj = availableVehicles.find((v) => v.id === targetVehicleId);
  const vehicleTypeMismatch = 
    selectedBookingForAssign && 
    selectedVehicleObj && 
    selectedBookingForAssign.vehicleTypeRequired.toLowerCase() !== selectedVehicleObj.vehicleType.toLowerCase();

  return (
    <div className="p-8 max-w-7xl mx-auto">
      {/* Title */}
      <div className="flex items-center justify-between gap-4 mb-8">
        <div>
          <h1 className="text-2xl font-bold text-[#0F172A] tracking-tight">Bookings</h1>
          <p className="text-sm text-[#64748B] mt-1">Create and manage passenger travel bookings and trip assignments</p>
        </div>

        {canEdit && (
          <button
            onClick={handleOpenCreate}
            className="py-2.5 px-4 bg-blue-600 hover:bg-blue-700 text-white font-medium rounded-lg text-sm shadow-sm transition flex items-center gap-2"
          >
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2.5} stroke="currentColor" className="w-4 h-4">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
            </svg>
            <span>Create Booking</span>
          </button>
        )}
      </div>

      {error && (
        <div className="mb-6 p-4 bg-red-50 border border-red-200 rounded-lg text-red-800 text-sm">
          {error}
        </div>
      )}

      {/* Toolbar Filters & Search */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 w-full mb-6">
        <form onSubmit={handleSearchSubmit} className="relative w-full sm:max-w-xs">
          <span className="absolute inset-y-0 left-0 pl-3 flex items-center text-gray-400">
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="w-4 h-4">
              <path strokeLinecap="round" strokeLinejoin="round" d="m21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607Z" />
            </svg>
          </span>
          <input
            type="text"
            placeholder="Search booking number, location, customer..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full pl-9 pr-4 py-2 bg-white border border-[#E2E8F0] rounded-lg text-sm text-[#0F172A] focus:outline-none focus:border-blue-500 transition"
          />
        </form>

        <div className="flex bg-gray-100 p-0.5 border border-[#E2E8F0] rounded-lg overflow-x-auto self-start">
          {['ALL', 'PENDING', 'ASSIGNED', 'STARTED', 'COMPLETED', 'CANCELLED'].map((status) => (
            <button
              key={status}
              onClick={() => {
                setFilterStatus(status);
                setPage(1);
              }}
              className={`px-3 py-1 rounded-md text-xs font-semibold uppercase tracking-wider transition-colors whitespace-nowrap ${
                filterStatus === status
                  ? 'bg-white text-[#0F172A] shadow-sm'
                  : 'text-[#64748B] hover:text-[#0F172A]'
              }`}
            >
              {status.replace('_', ' ').toLowerCase()}
            </button>
          ))}
        </div>
      </div>

      {/* Bookings List Card */}
      <div className="bg-white border border-[#E2E8F0] rounded-xl overflow-hidden shadow-sm animate-fade-in-up">
        {loading && !hasLoadedOnce ? (
          <TableSkeleton rows={6} columns={canEdit ? 8 : 7} />
        ) : bookings.length === 0 && !loading ? (
          <div className="p-14 text-center text-[#64748B] flex flex-col items-center gap-2">
            <svg className="w-9 h-9 text-slate-300" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 0 1 2.25-2.25h13.5A2.25 2.25 0 0 1 21 7.5v11.25m-18 0A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75m-18 0v-7.5A2.25 2.25 0 0 1 5.25 9h13.5A2.25 2.25 0 0 1 21 11.25v7.5" />
            </svg>
            <p className="text-sm font-medium">No bookings found. Click &quot;Create Booking&quot; to add one.</p>
          </div>
        ) : (
          <div className={`overflow-x-auto transition-opacity duration-200 ${loading ? 'opacity-60 pointer-events-none' : 'opacity-100'}`}>
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#E2E8F0] text-xs font-semibold text-[#64748B] uppercase tracking-wider bg-[#F8FAFC]">
                  <th className="py-3 px-6">Booking Code</th>
                  <th className="py-3 px-6">Customer</th>
                  <th className="py-3 px-6">Trip & Vehicle</th>
                  <th className="py-3 px-6">Assigned Resource</th>
                  <th className="py-3 px-6">Locations (Pickup &rarr; Drop)</th>
                  <th className="py-3 px-6">Pickup Date & Time</th>
                  <th className="py-3 px-6">Status</th>
                  {canEdit && <th className="py-3 px-6 text-right">Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]/80 text-sm">
                {bookings.map((booking) => {
                  const activeAssignment = booking.assignments?.[0];
                  return (
                    <tr key={booking.id} className="hover:bg-[#F8FAFC] transition-colors">
                      <td className="py-4 px-6">
                        <div className="font-bold text-[#0F172A] tracking-wider font-mono text-xs bg-gray-50 border border-[#E2E8F0] px-2 py-1 rounded inline-block">
                          {booking.bookingNumber}
                        </div>
                        {booking.employeeId && (
                          <div className="text-[10px] text-gray-500 font-mono mt-1">
                            Emp: {booking.employeeId}
                          </div>
                        )}
                      </td>
                      <td className="py-4 px-6">
                        <div className="font-medium text-[#0F172A]">
                          {booking.customer ? booking.customer.name : 'Unknown Customer'}
                        </div>
                        {booking.customer?.companyName && (
                          <div className="text-[10px] text-gray-500 font-semibold tracking-wide uppercase mt-0.5">
                            {booking.customer.companyName}
                          </div>
                        )}
                        {booking.guestName && (
                          <div className="text-[11px] text-[#64748B] mt-1 font-medium bg-gray-50 border border-gray-100 px-1.5 py-0.5 rounded inline-block">
                            <span className="font-bold text-[#475569]">Guest:</span> {booking.guestSalutation} {booking.guestName}
                          </div>
                        )}
                        {booking.bookingBy && (
                          <div className="text-[10px] text-[#64748B] mt-0.5">
                            <span className="font-semibold text-gray-600">Booked by:</span> {booking.bookingBy}
                          </div>
                        )}
                      </td>
                      <td className="py-4 px-6">
                        <span className="inline-block text-xs font-semibold text-blue-600 bg-blue-50 border border-blue-100 rounded px-1.5 py-0.5 uppercase tracking-wide">
                          {booking.tripType.replace('_', ' ')}
                        </span>
                        <div className="text-xs text-[#64748B] mt-1 font-medium">Req: {booking.vehicleTypeRequired}</div>
                      </td>
                      <td className="py-4 px-6">
                        {activeAssignment ? (
                          <div className="space-y-1">
                            <div className="flex items-center gap-1.5 text-xs font-semibold text-[#0F172A]">
                              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-3.5 h-3.5 text-blue-600">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 6a3.75 3.75 0 1 1-7.5 0 3.75 3.75 0 0 1 7.5 0ZM4.501 20.118a7.5 7.5 0 0 1 14.998 0A17.933 17.933 0 0 1 12 21.75c-2.676 0-5.216-.584-7.499-1.632Z" />
                              </svg>
                              <span>{activeAssignment.driver?.name || 'Assigned Driver'}</span>
                            </div>
                            <div className="flex items-center gap-1.5 text-xs text-[#64748B] font-mono">
                              <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-3.5 h-3.5 text-emerald-600">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M8.25 18.75a1.5 1.5 0 0 1-3 0m3 0a1.5 1.5 0 0 0-3 0m3 0h6m-9 0H3.375a1.125 1.125 0 0 1-1.125-1.125V14.25m17.25 4.5a1.5 1.5 0 0 1-3 0m3 0a1.5 1.5 0 0 0-3 0m3 0h1.125c.621 0 1.129-.504 1.09-1.124l-.847-13.56a1.978 1.978 0 0 0-1.972-1.854l-5.322.024" />
                              </svg>
                              <span className="font-bold text-[#0F172A] bg-gray-50 border border-[#E2E8F0] px-1.5 py-0.5 rounded text-[11px]">{activeAssignment.vehicle?.vehicleNumber || 'Cab'}</span>
                              {activeAssignment.vehicle?.model && <span className="text-[10px]">({activeAssignment.vehicle.model})</span>}
                            </div>
                          </div>
                        ) : (
                          <span className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded font-semibold inline-block">
                            Unassigned
                          </span>
                        )}
                      </td>
                      <td className="py-4 px-6">
                        <div className="flex flex-col gap-1 max-w-xs text-xs">
                          <div className="flex items-start gap-1.5">
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 mt-1 shrink-0"></span>
                            <span className="text-[#0F172A] truncate" title={booking.pickupLocation}>
                              {booking.pickupLocation}
                            </span>
                          </div>
                          <div className="flex items-start gap-1.5">
                            <span className="w-1.5 h-1.5 rounded-full bg-red-500 mt-1 shrink-0"></span>
                            <span className="text-[#64748B] truncate" title={booking.dropLocation}>
                              {booking.dropLocation}
                            </span>
                          </div>
                        </div>
                      </td>
                      <td className="py-4 px-6">
                        <div className="text-[#0F172A] font-medium">
                          {booking.pickupDate ? new Date(booking.pickupDate).toLocaleDateString('en-GB') : 'N/A'}
                        </div>
                        <div className="text-xs text-[#64748B] mt-0.5">{formatTimeTo24h(booking.pickupTime)}</div>
                      </td>
                      <td className="py-4 px-6">
                        <span className={`inline-block px-2.5 py-0.5 text-[10px] font-bold rounded-full uppercase ${
                          booking.status === 'PENDING' ? 'text-amber-700 bg-amber-50 border border-amber-200' :
                          booking.status === 'ASSIGNED' ? 'text-indigo-700 bg-indigo-50 border border-indigo-200' :
                          booking.status === 'STARTED' ? 'text-blue-700 bg-blue-50 border border-blue-200' :
                          booking.status === 'COMPLETED' ? 'text-emerald-700 bg-emerald-50 border border-emerald-200' :
                          'text-red-700 bg-red-50 border border-red-200'
                        }`}>
                          {booking.status.replace('_', ' ')}
                        </span>
                        {(() => {
                          const ds = booking.dutySlip;
                          const inv = ds?.trip?.invoiceItems?.[0]?.invoice;
                          const billingState = ds?.pricingSnapshot?.billingState;
                          if (inv) {
                            return (
                              <div className="mt-1">
                                <span className="inline-block px-2 py-0.5 text-[9px] font-bold rounded bg-blue-50 text-blue-700 border border-blue-200">
                                  Bill: {inv.invoiceNumber}
                                </span>
                              </div>
                            );
                          }
                          if (billingState === 'BILLED_CLOSED') {
                            return (
                              <div className="mt-1">
                                <span className="inline-block px-2 py-0.5 text-[9px] font-bold rounded bg-slate-100 text-slate-700 border border-slate-300">
                                  DS: Billed &amp; Closed
                                </span>
                              </div>
                            );
                          }
                          if (billingState === 'OPEN_FOR_REBOOKING' || billingState === 'OPEN_FOR_REBILL') {
                            return (
                              <div className="mt-1">
                                <span className="inline-block px-2 py-0.5 text-[9px] font-bold rounded bg-amber-50 text-amber-700 border border-amber-200">
                                  DS: Open
                                </span>
                              </div>
                            );
                          }
                          return null;
                        })()}
                      </td>
                      {canEdit && (
                        <td className="py-4 px-6 text-right">
                          <div className="inline-flex items-center gap-1.5 justify-end flex-wrap">
                          {(!activeAssignment || booking.status === 'PENDING') && booking.status !== 'CANCELLED' && (
                            <button
                              onClick={() => handleOpenAssign(booking)}
                              className="px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 bg-blue-600 border border-blue-500 rounded-lg transition active:scale-[0.97] shadow-sm cursor-pointer"
                            >
                              Assign
                            </button>
                          )}
                          {booking.dutySlip && (
                            <button
                              onClick={() => downloadPdf(booking.dutySlip!.id, booking.dutySlip!.dutySlipNumber)}
                              className="px-2.5 py-1.5 text-xs font-semibold text-blue-700 hover:text-blue-800 bg-blue-50 hover:bg-blue-100 border border-blue-100 rounded-lg transition active:scale-[0.97] cursor-pointer"
                            >
                              Print Slip
                            </button>
                          )}
                          <button
                            onClick={() => handleOpenEdit(booking)}
                            className="px-2.5 py-1.5 text-xs font-semibold text-[#64748B] hover:text-[#0F172A] bg-white hover:bg-slate-50 border border-[#E2E8F0] rounded-lg transition active:scale-[0.97] cursor-pointer"
                          >
                            Edit
                          </button>
                          {booking.status !== 'CANCELLED' && (
                            <button
                              onClick={() => handleOpenCancel(booking)}
                              className="px-2.5 py-1.5 text-xs font-semibold text-amber-700 hover:text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded-lg transition active:scale-[0.97] cursor-pointer"
                            >
                              Cancel
                            </button>
                          )}
                          <button
                            onClick={() => setDeletingBooking(booking)}
                            className="px-2.5 py-1.5 text-xs font-semibold text-red-600 hover:text-red-700 bg-red-50 hover:bg-red-100 border border-red-100 rounded-lg transition active:scale-[0.97] cursor-pointer"
                          >
                            Delete
                          </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination */}
        {hasLoadedOnce && (
          <PaginationBar
            page={page}
            totalPages={totalPages}
            total={total}
            limit={limit}
            loading={loading}
            itemLabel="bookings"
            onPageChange={(next) => setPage(next)}
            onLimitChange={(nextLimit) => {
              setLimit(nextLimit);
              setPage(1);
            }}
          />
        )}
      </div>

      {/* Cancel Booking & Manage Duty Slip Modal */}
      {cancellingBooking && (() => {
        const linkedSlip = cancellingBooking.dutySlip;
        const linkedTrip = linkedSlip?.trip;
        const linkedInvoice = linkedTrip?.invoiceItems?.[0]?.invoice;
        const isPaidInvoice = linkedInvoice?.status === 'PAID';
        const hasPartialPay = linkedInvoice && Number(linkedInvoice.paidAmount || 0) > 0;

        return (
          <div
            onClick={() => !cancelSubmitting && setCancellingBooking(null)}
            className="fixed inset-0 bg-slate-900/60 backdrop-blur-[2px] z-[99999] flex items-center justify-center p-4 animate-fade-in"
          >
            <form
              onSubmit={handleConfirmCancel}
              onClick={(e) => e.stopPropagation()}
              className="bg-white rounded-2xl max-w-xl w-full overflow-hidden shadow-2xl border border-slate-200 animate-scale-up flex flex-col max-h-[90vh]"
            >
              <div className="px-6 py-4 bg-gradient-to-r from-amber-50 to-white border-b border-slate-200 flex items-start justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-700 border border-amber-200 flex items-center justify-center shrink-0">
                    <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9 3.75h.008v.008H12v-.008Z" />
                    </svg>
                  </div>
                  <div>
                    <h3 className="text-base font-bold text-slate-900">
                      Cancel Booking #{cancellingBooking.bookingNumber}
                    </h3>
                    <p className="text-xs text-slate-600 mt-0.5">
                      Choose how to handle the linked duty slip and bill
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setCancellingBooking(null)}
                  className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg transition cursor-pointer"
                >
                  <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>

              <div className="p-6 space-y-5 overflow-y-auto flex-1">
                {/* Summary Strip */}
                <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                  <div>
                    <span className="text-[10px] font-bold text-slate-500 uppercase block">Customer</span>
                    <span className="font-semibold text-slate-900 truncate block">{cancellingBooking.customer?.name}</span>
                  </div>
                  <div>
                    <span className="text-[10px] font-bold text-slate-500 uppercase block">Duty Slip</span>
                    <span className="font-mono font-bold text-blue-700">
                      {linkedSlip ? `#${linkedSlip.dutySlipNumber} (${linkedSlip.status || 'DRAFT'})` : 'None'}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] font-bold text-slate-500 uppercase block">Linked Bill</span>
                    <span className={`font-semibold ${linkedInvoice ? 'text-indigo-700' : 'text-slate-500'}`}>
                      {linkedInvoice ? `${linkedInvoice.invoiceNumber} (${linkedInvoice.status})` : 'Not billed'}
                    </span>
                  </div>
                </div>

                {cancelError && (
                  <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-xs font-medium text-red-700 animate-fade-in">
                    {cancelError}
                  </div>
                )}

                {/* Duty Slip Action Radio Cards */}
                <div className="space-y-2.5">
                  <p className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                    What should happen to the duty slip?
                  </p>

                  {/* Option 1: Open for another booking */}
                  <label
                    className={`flex items-start gap-3 p-3.5 rounded-xl border cursor-pointer transition-all ${
                      cancelAction === 'OPEN_FOR_REBOOKING'
                        ? 'border-blue-500 bg-blue-50/60 ring-2 ring-blue-100'
                        : 'border-slate-200 hover:border-slate-300 bg-white'
                    }`}
                  >
                    <input
                      type="radio"
                      name="cancelAction"
                      checked={cancelAction === 'OPEN_FOR_REBOOKING'}
                      onChange={() => setCancelAction('OPEN_FOR_REBOOKING')}
                      className="mt-0.5 accent-blue-600 cursor-pointer"
                    />
                    <div className="flex-1 min-w-0">
                      <span className="text-xs font-bold text-slate-900 block">
                        Open Duty Slip for Another Booking
                      </span>
                      <span className="text-[11px] text-slate-600 block mt-0.5">
                        Keeps the duty slip open and unbilled so it can be reused for a new booking or transferred right now.
                      </span>
                      {cancelAction === 'OPEN_FOR_REBOOKING' && linkedSlip && (
                        <div className="mt-3">
                          <label className="block text-[10px] font-bold text-slate-600 uppercase mb-1">
                            Transfer directly to another booking (optional)
                          </label>
                          <select
                            disabled={cancelLoadingOptions}
                            value={cancelTargetBookingId}
                            onChange={(e) => setCancelTargetBookingId(e.target.value)}
                            className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-xs text-slate-800 focus:outline-none focus:border-blue-500"
                          >
                            <option value="">
                              {cancelLoadingOptions
                                ? 'Loading eligible bookings…'
                                : '— Leave open without assigning now —'}
                            </option>
                            {transferBookings.map((b) => (
                              <option key={b.id} value={b.id}>
                                #{b.bookingNumber} · {b.customer?.name} ({b.pickupDate ? new Date(b.pickupDate).toLocaleDateString('en-GB') : ''})
                              </option>
                            ))}
                          </select>
                        </div>
                      )}
                    </div>
                  </label>

                  {/* Option 2: Mark billed & cancel */}
                  <label
                    className={`flex items-start gap-3 p-3.5 rounded-xl border cursor-pointer transition-all ${
                      cancelAction === 'MARK_BILLED_AND_CANCEL'
                        ? 'border-emerald-500 bg-emerald-50/60 ring-2 ring-emerald-100'
                        : 'border-slate-200 hover:border-slate-300 bg-white'
                    }`}
                  >
                    <input
                      type="radio"
                      name="cancelAction"
                      checked={cancelAction === 'MARK_BILLED_AND_CANCEL'}
                      onChange={() => setCancelAction('MARK_BILLED_AND_CANCEL')}
                      className="mt-0.5 accent-emerald-600 cursor-pointer"
                    />
                    <div className="flex-1 min-w-0">
                      <span className="text-xs font-bold text-slate-900 block">
                        Mark Duty Slip as Billed &amp; Cancel Booking
                      </span>
                      <span className="text-[11px] text-slate-600 block mt-0.5">
                        Marks the duty slip as <strong>Billed &amp; Cancelled</strong> so it won&apos;t reappear in pending unbilled lists (you can reopen it anytime from Duty Slips).
                      </span>
                    </div>
                  </label>

                  {/* Option 3: Move to another bill */}
                  <label
                    className={`flex items-start gap-3 p-3.5 rounded-xl border transition-all ${
                      !linkedTrip
                        ? 'border-slate-200 bg-slate-50 opacity-60 cursor-not-allowed'
                        : cancelAction === 'MOVE_TO_INVOICE'
                          ? 'border-indigo-500 bg-indigo-50/60 ring-2 ring-indigo-100 cursor-pointer'
                          : 'border-slate-200 hover:border-slate-300 bg-white cursor-pointer'
                    }`}
                  >
                    <input
                      type="radio"
                      name="cancelAction"
                      disabled={!linkedTrip}
                      checked={cancelAction === 'MOVE_TO_INVOICE'}
                      onChange={() => setCancelAction('MOVE_TO_INVOICE')}
                      className="mt-0.5 accent-indigo-600 cursor-pointer disabled:cursor-not-allowed"
                    />
                    <div className="flex-1 min-w-0">
                      <span className="text-xs font-bold text-slate-900 block">
                        Move Duty Slip to Another Bill
                      </span>
                      <span className="text-[11px] text-slate-600 block mt-0.5">
                        {linkedTrip
                          ? 'Re-attaches this closed duty slip to another active bill for the same customer and recalculates totals automatically.'
                          : 'Available only after a duty slip has been closed.'}
                      </span>
                      {cancelAction === 'MOVE_TO_INVOICE' && linkedTrip && (
                        <div className="mt-3">
                          <label className="block text-[10px] font-bold text-slate-600 uppercase mb-1">
                            Select Target Bill *
                          </label>
                          <select
                            required
                            disabled={cancelLoadingOptions}
                            value={cancelTargetInvoiceId}
                            onChange={(e) => setCancelTargetInvoiceId(e.target.value)}
                            className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-xs text-slate-800 focus:outline-none focus:border-indigo-500"
                          >
                            {cancelLoadingOptions ? (
                              <option value="">Loading customer bills…</option>
                            ) : eligibleInvoices.length === 0 ? (
                              <option value="">No other active bills found for this customer</option>
                            ) : (
                              eligibleInvoices.map((inv) => (
                                <option key={inv.id} value={inv.id}>
                                  {inv.invoiceNumber} · ₹{Number(inv.totalAmount).toFixed(2)} ({inv.status})
                                </option>
                              ))
                            )}
                          </select>
                        </div>
                      )}
                    </div>
                  </label>
                </div>

                {/* Linked bill cancellation toggle */}
                {linkedInvoice && cancelAction !== 'MOVE_TO_INVOICE' && (
                  <label className="flex items-start gap-2.5 p-3 rounded-xl bg-rose-50/70 border border-rose-200 cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={isPaidInvoice}
                      checked={cancelEntireBill}
                      onChange={(e) => setCancelEntireBill(e.target.checked)}
                      className="mt-0.5 accent-rose-600 cursor-pointer disabled:cursor-not-allowed"
                    />
                    <div className="text-xs">
                      <span className="font-bold text-rose-900 block">
                        Also cancel entire linked bill ({linkedInvoice.invoiceNumber})
                      </span>
                      <span className="text-[11px] text-rose-700 block mt-0.5">
                        {isPaidInvoice
                          ? 'This bill is fully PAID and cannot be cancelled directly.'
                          : hasPartialPay
                            ? 'Warning: this bill has partial payments recorded. Review payments before cancelling.'
                            : 'Leave unchecked to only remove this booking’s duty slip from the bill and recalculate.'}
                      </span>
                    </div>
                  </label>
                )}

                {/* Reason */}
                <div>
                  <label className="block text-xs font-semibold text-slate-600 uppercase tracking-wider mb-1.5">
                    Cancellation Reason (optional)
                  </label>
                  <input
                    type="text"
                    value={cancelReason}
                    onChange={(e) => setCancelReason(e.target.value)}
                    placeholder="e.g. Guest rescheduled trip, duplicate booking, billing correction..."
                    className="w-full px-3 py-2.5 bg-white border border-slate-200 rounded-lg text-xs text-slate-800 focus:outline-none focus:border-blue-500"
                  />
                </div>
              </div>

              <div className="px-6 py-4 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-3">
                <button
                  type="button"
                  disabled={cancelSubmitting}
                  onClick={() => setCancellingBooking(null)}
                  className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-800 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg transition cursor-pointer"
                >
                  Keep Booking
                </button>
                <button
                  type="submit"
                  disabled={cancelSubmitting || (cancelAction === 'MOVE_TO_INVOICE' && !cancelTargetInvoiceId)}
                  className="px-4 py-2 text-xs font-semibold text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-50 rounded-lg transition active:scale-[0.98] shadow-sm cursor-pointer inline-flex items-center gap-1.5"
                >
                  {cancelSubmitting ? 'Cancelling…' : 'Confirm Cancellation'}
                </button>
              </div>
            </form>
          </div>
        );
      })()}

      {/* Creation / Edition Slide-over Modal */}
      {isFormOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-end bg-slate-900/40 backdrop-blur-sm">
          <div className="w-full max-w-[500px] h-full bg-white border-l border-[#E2E8F0] p-6 shadow-2xl overflow-y-auto flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between mb-6">
                <h3 className="text-lg font-bold text-[#0F172A]">
                  {editingId ? 'Edit Booking Details' : 'Create New Booking'}
                </h3>
                <button
                  onClick={() => setIsFormOpen(false)}
                  className="p-1.5 text-gray-400 hover:text-gray-600 transition"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-5 h-5">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>

              {formError && (
                <div className="mb-6 p-4 bg-red-50 border border-red-200 rounded-lg text-red-800 text-sm">
                  {formError}
                </div>
              )}

              <form onSubmit={handleFormSubmit} className="space-y-4">
                {editingId && (
                  <div>
                    <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-2">
                      Booking Status
                    </label>
                    <div className="grid grid-cols-5 gap-1.5">
                      {BOOKING_STATUSES.map((status) => (
                        <button
                          key={status}
                          type="button"
                          onClick={() => setFormData({ ...formData, status })}
                          className={`py-2 text-center rounded-lg text-[9px] font-bold uppercase border transition-all ${
                            formData.status === status
                              ? 'bg-blue-600 border-blue-600 text-white shadow-sm'
                              : 'bg-white border-[#E2E8F0] text-[#64748B] hover:text-[#0F172A]'
                          }`}
                        >
                          {status.toLowerCase()}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-2">
                    Select Customer
                  </label>
                  <select
                    required
                    value={formData.customerId}
                    onChange={(e) => {
                      const cId = e.target.value;
                      setFormData({ ...formData, customerId: cId });
                      fetchCustomerRates(cId);
                    }}
                    className="w-full px-4 py-2.5 bg-white border border-[#E2E8F0] rounded-lg text-[#0F172A] text-sm focus:outline-none focus:border-blue-600 transition"
                  >
                    <option value="">-- Choose Customer --</option>
                    {customers.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} {c.companyName ? `(${c.companyName})` : ''}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-2">
                      Salutation
                    </label>
                    <select
                      value={formData.guestSalutation}
                      onChange={(e) => setFormData({ ...formData, guestSalutation: e.target.value })}
                      className="w-full px-4 py-2.5 bg-white border border-[#E2E8F0] rounded-lg text-[#0F172A] text-sm focus:outline-none focus:border-blue-600 transition"
                    >
                      <option value="Mr">Mr.</option>
                      <option value="Mrs">Mrs.</option>
                      <option value="Ms">Ms.</option>
                      <option value="Dr">Dr.</option>
                      <option value="Prof">Prof.</option>
                    </select>
                  </div>
                  <div className="col-span-2">
                    <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-2">
                      Guest / Passenger Name
                    </label>
                    <input
                      type="text"
                      value={formData.guestName}
                      onChange={(e) => setFormData({ ...formData, guestName: e.target.value })}
                      placeholder="Passenger name"
                      className="w-full px-4 py-2.5 bg-white border border-[#E2E8F0] rounded-lg text-[#0F172A] text-sm focus:outline-none focus:border-blue-600 transition"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-2">
                      Booked By
                    </label>
                    <input
                      type="text"
                      value={formData.bookingBy}
                      onChange={(e) => setFormData({ ...formData, bookingBy: e.target.value })}
                      placeholder="Booked by name"
                      className="w-full px-4 py-2.5 bg-white border border-[#E2E8F0] rounded-lg text-[#0F172A] text-sm focus:outline-none focus:border-blue-600 transition"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-2">
                      Employee ID
                    </label>
                    <input
                      type="text"
                      value={formData.employeeId}
                      onChange={(e) => setFormData({ ...formData, employeeId: e.target.value })}
                      placeholder="Employee ID (optional)"
                      className="w-full px-4 py-2.5 bg-white border border-[#E2E8F0] rounded-lg text-[#0F172A] text-sm focus:outline-none focus:border-blue-600 transition"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-2">
                    Special Remarks / Instructions
                  </label>
                  <textarea
                    value={formData.remarks}
                    onChange={(e) => setFormData({ ...formData, remarks: e.target.value })}
                    placeholder="Enter special instructions or remarks"
                    rows={2}
                    className="w-full px-4 py-2.5 bg-white border border-[#E2E8F0] rounded-lg text-[#0F172A] text-sm focus:outline-none focus:border-blue-600 transition resize-none"
                  />
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-2">
                      Trip Type
                    </label>
                    <select
                      required
                      value={formData.tripType}
                      onChange={(e) => {
                        const tripType = BOOKING_TRIP_TYPES.find((value) => value === e.target.value);
                        if (tripType) setFormData({ ...formData, tripType });
                      }}
                      className="w-full px-4 py-2.5 bg-white border border-[#E2E8F0] rounded-lg text-[#0F172A] text-sm focus:outline-none focus:border-blue-600 transition"
                    >
                      <option value="LOCAL">Local Trip</option>
                      <option value="AIRPORT_TRANSFER">Airport Transfer</option>
                      <option value="OUTSTATION">Outstation</option>
                      <option value="HOURLY_RENTAL">Hourly Rental</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-2">
                      Vehicle Type Required
                    </label>
                    <select
                      required
                      value={formData.vehicleTypeRequired}
                      onChange={(e) => setFormData({ ...formData, vehicleTypeRequired: e.target.value })}
                      className="w-full px-4 py-2.5 bg-white border border-[#E2E8F0] rounded-lg text-[#0F172A] text-sm focus:outline-none focus:border-blue-600 transition"
                    >
                      {categories.length > 0 ? (
                        categories.map((cat) => (
                          <option key={cat.id} value={cat.name}>
                            {cat.name}
                          </option>
                        ))
                      ) : (
                        <>
                          <option value="Sedan">Sedan</option>
                          <option value="SUV">SUV</option>
                          <option value="MUV">MUV</option>
                          <option value="Luxury">Luxury</option>
                          <option value="Tempo Traveller">Tempo Traveller</option>
                          <option value="Bus">Bus</option>
                        </>
                      )}
                    </select>
                  </div>
                </div>

                {(() => {
                  const matchedRc = custRateCards.find((rc) =>
                    rc.vehicleCategory?.name?.toLowerCase() === formData.vehicleTypeRequired?.toLowerCase()
                  );
                  if (!matchedRc) return null;
                  const baseKm = Number(matchedRc.fullKm || matchedRc.minKm || matchedRc.includedKm || 120);
                  const baseHr = Number(matchedRc.fullHr || matchedRc.minHr || 12);
                  const baseFare = Number(matchedRc.fullDayRate || matchedRc.halfDayRate || 0);

                  return (
                    <div className="p-3.5 bg-blue-50/80 border border-blue-200 rounded-xl flex items-center justify-between text-xs animate-fade-in">
                      <div className="flex items-center gap-2.5">
                        <div className="w-7 h-7 rounded-lg bg-blue-600 text-white flex items-center justify-center font-bold text-xs shrink-0">
                          ₹
                        </div>
                        <div>
                          <span className="font-bold text-slate-800 block">
                            Rate Card: {baseKm} KM / {baseHr} Hrs Package
                          </span>
                          <span className="text-slate-600">
                            Base: <strong className="text-blue-700">₹{baseFare.toLocaleString('en-IN')}</strong> • Extra KM: ₹{matchedRc.extraKmRate}/km • Extra Hr: ₹{matchedRc.extraHourRate}/hr
                          </span>
                        </div>
                      </div>
                      {Number(matchedRc.outstationRatePerKm) > 0 && (
                        <span className="text-[11px] text-slate-500 font-medium hidden sm:inline-block">
                          Outstation: ₹{matchedRc.outstationRatePerKm}/km
                        </span>
                      )}
                    </div>
                  );
                })()}

                <div>
                  <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-2">
                    Pickup Location Address
                  </label>
                  <textarea
                    required
                    value={formData.pickupLocation}
                    onChange={(e) => setFormData({ ...formData, pickupLocation: e.target.value })}
                    placeholder="Enter complete pickup address"
                    rows={2}
                    className="w-full px-4 py-2.5 bg-white border border-[#E2E8F0] rounded-lg text-[#0F172A] text-sm focus:outline-none focus:border-blue-600 transition resize-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-2">
                    Drop Location Address
                  </label>
                  <textarea
                    required
                    value={formData.dropLocation}
                    onChange={(e) => setFormData({ ...formData, dropLocation: e.target.value })}
                    placeholder="Enter complete drop address"
                    rows={2}
                    className="w-full px-4 py-2.5 bg-white border border-[#E2E8F0] rounded-lg text-[#0F172A] text-sm focus:outline-none focus:border-blue-600 transition resize-none"
                  />
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-2">
                      Pickup Date
                    </label>
                    <DatePicker
                      value={formData.pickupDate}
                      onChange={(val) => setFormData({ ...formData, pickupDate: val })}
                      format="DD/MM/YYYY"
                      placeholder="DD/MM/YYYY"
                      required
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-2">
                      Pickup Time (24h)
                    </label>
                    <input
                      type="text"
                      placeholder="HH:mm"
                      maxLength={5}
                      required
                      value={formData.pickupTime}
                      onChange={(e) => setFormData({ ...formData, pickupTime: handleTimeChange(e.target.value) })}
                      className="w-full px-4 py-2.5 bg-white border border-[#E2E8F0] rounded-lg text-[#0F172A] text-sm focus:outline-none focus:border-blue-600 transition text-xs"
                    />
                  </div>
                </div>

                {/* Driver and Cab Manual Selection */}
                <div className="border-t border-b border-[#E2E8F0] py-4 my-2 space-y-4 bg-blue-50/40 -mx-6 px-6">
                  <h4 className="text-xs font-bold text-blue-800 uppercase tracking-wider flex items-center gap-1.5">
                    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4 text-blue-600 shrink-0">
                      <path d="M8 16.5a1.5 1.5 0 11-3 0 1.5 1.5 0 013 0zM15 16.5a1.5 1.5 0 11-3 0 1.5 1.5 0 013 0z" />
                      <path d="M3 4a1 1 0 00-1 1v10a1 1 0 001 1h1.05a2.5 2.5 0 014.9 0h2.1a2.5 2.5 0 014.9 0H17a1 1 0 001-1v-5l-2-4H3z" />
                    </svg>
                    <span>Manual Driver & Cab Assignment</span>
                  </h4>

                  <div className="space-y-3">
                    <div>
                      <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-1.5">
                        Select Driver
                      </label>
                      <select
                        value={formData.driverId}
                        onChange={(e) => setFormData({ ...formData, driverId: e.target.value })}
                        className="w-full px-4 py-2 bg-white border border-[#E2E8F0] rounded-lg text-[#0F172A] text-sm focus:outline-none focus:border-blue-600 transition"
                      >
                        <option value="">-- No Driver Assigned (Keep Pending) --</option>
                        {allDrivers.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name} ({d.mobile}) [{d.status}]
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-1.5">
                        Select Cab / Vehicle
                      </label>
                      <select
                        value={formData.vehicleId}
                        onChange={(e) => setFormData({ ...formData, vehicleId: e.target.value })}
                        className="w-full px-4 py-2 bg-white border border-[#E2E8F0] rounded-lg text-[#0F172A] text-sm focus:outline-none focus:border-blue-600 transition"
                      >
                        <option value="">-- No Cab Assigned (Keep Pending) --</option>
                        {allVehicles.map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.vehicleNumber} - {v.model} ({v.vehicleType}) [{v.status}]
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>
              </form>
            </div>

            <div className="mt-8 border-t border-[#E2E8F0] pt-4 flex gap-3">
              <button
                type="button"
                onClick={() => setIsFormOpen(false)}
                className="w-1/2 py-2.5 bg-white border border-[#E2E8F0] text-[#64748B] hover:text-[#0F172A] rounded-lg text-sm transition font-medium"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleFormSubmit}
                disabled={submitting}
                className="w-1/2 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm transition font-semibold flex items-center justify-center shadow-sm"
              >
                {submitting ? 'Saving...' : 'Save Booking'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Dispatch Assignment Drawer */}
      {isAssignDrawerOpen && selectedBookingForAssign && (
        <div className="fixed inset-0 z-50 flex items-center justify-end bg-slate-900/40 backdrop-blur-sm">
          <div className="w-full max-w-[500px] h-full bg-white border-l border-[#E2E8F0] p-6 shadow-2xl overflow-y-auto flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between mb-6">
                <div>
                  <h3 className="text-lg font-bold text-[#0F172A]">Dispatch Assignment</h3>
                  <p className="text-xs text-[#64748B] mt-0.5">Allocate conflict-free resources for {selectedBookingForAssign.bookingNumber}</p>
                </div>
                <button
                  onClick={() => setIsAssignDrawerOpen(false)}
                  className="p-1.5 text-gray-400 hover:text-gray-600 transition"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-5 h-5">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>

              {drawerError && (
                <div className="mb-6 p-4 bg-red-50 border border-red-200 rounded-lg text-red-800 text-sm">
                  {drawerError}
                </div>
              )}

              {loadingResources ? (
                <div className="p-12 flex justify-center">
                  <svg className="animate-spin h-8 w-8 text-blue-600" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                  </svg>
                </div>
              ) : (
                <form onSubmit={handleAssignSubmit} className="space-y-6">
                  {/* Summary card */}
                  <div className="p-4 bg-gray-50 border border-[#E2E8F0] rounded-lg text-xs space-y-2">
                    <div>
                      <span className="font-bold text-[#0F172A] block uppercase tracking-wider text-[10px]">Customer:</span>
                      <span className="text-[#64748B] font-medium">{selectedBookingForAssign.customer?.name} {selectedBookingForAssign.customer?.companyName ? `(${selectedBookingForAssign.customer.companyName})` : ''}</span>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <span className="font-bold text-[#0F172A] block uppercase tracking-wider text-[10px]">Requested Date/Time:</span>
                        <span className="text-[#64748B] font-medium">{new Date(selectedBookingForAssign.pickupDate).toLocaleDateString('en-GB')} at {formatTimeTo24h(selectedBookingForAssign.pickupTime)}</span>
                      </div>
                      <div>
                        <span className="font-bold text-[#0F172A] block uppercase tracking-wider text-[10px]">Requested Vehicle Type:</span>
                        <span className="text-blue-700 bg-blue-50 border border-blue-100 font-bold px-1.5 py-0.5 rounded text-[10px] w-fit inline-block mt-0.5 uppercase">
                          {selectedBookingForAssign.vehicleTypeRequired}
                        </span>
                      </div>
                    </div>
                    <div>
                      <span className="font-bold text-[#0F172A] block uppercase tracking-wider text-[10px]">Route:</span>
                      <span className="text-[#64748B] font-medium truncate block">{selectedBookingForAssign.pickupLocation} &rarr; {selectedBookingForAssign.dropLocation}</span>
                    </div>
                  </div>

                  {/* Mode Toggle Tabs */}
                  <div className="flex bg-gray-100 p-1 rounded-lg border border-[#E2E8F0] text-xs font-semibold">
                    <button
                      type="button"
                      onClick={() => setAssignMode('REGISTERED')}
                      className={`w-1/2 py-2 rounded-md transition-all flex items-center justify-center gap-1.5 ${
                        assignMode === 'REGISTERED'
                          ? 'bg-white text-blue-600 shadow-sm font-bold'
                          : 'text-gray-500 hover:text-gray-900'
                      }`}
                    >
                      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5">
                        <path d="M10 9a3 3 0 100-6 3 3 0 000 6zm-7 9a7 7 0 1114 0H3z" />
                      </svg>
                      <span>Registered Fleet</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setAssignMode('MANUAL')}
                      className={`w-1/2 py-2 rounded-md transition-all flex items-center justify-center gap-1.5 ${
                        assignMode === 'MANUAL'
                          ? 'bg-white text-blue-600 shadow-sm font-bold'
                          : 'text-gray-500 hover:text-gray-900'
                      }`}
                    >
                      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4">
                        <path fillRule="evenodd" d="M10 2a8 8 0 100 16 8 8 0 000-16zM3.25 10a6.75 6.75 0 1113.5 0 6.75 6.75 0 01-13.5 0z" clipRule="evenodd" />
                        <path d="M12.25 7.5a.75.75 0 00-1.06-1.06L9 8.69 7.81 7.5a.75.75 0 00-1.06 1.06L7.94 9.75l-1.19 1.19a.75.75 0 101.06 1.06L9 10.81l1.19 1.19a.75.75 0 001.06-1.06l-1.19-1.19 1.19-1.19z" />
                      </svg>
                      <span>Manual / Custom Entry</span>
                    </button>
                  </div>

                  {assignMode === 'REGISTERED' ? (
                    <>
                      {/* Driver Dropdown */}
                      <div>
                        <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-2">
                          Select Available Driver
                        </label>
                        <select
                          required
                          value={targetDriverId}
                          onChange={(e) => setTargetDriverId(e.target.value)}
                          className="w-full px-4 py-2.5 bg-white border border-[#E2E8F0] rounded-lg text-[#0F172A] text-sm focus:outline-none focus:border-blue-600 transition"
                        >
                          {availableDrivers.length === 0 ? (
                            <option value="">No drivers available on this date</option>
                          ) : (
                            availableDrivers.map((d) => (
                              <option key={d.id} value={d.id}>
                                {d.name} ({d.mobile})
                              </option>
                            ))
                          )}
                        </select>
                      </div>

                      {/* Vehicle Dropdown */}
                      <div>
                        <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-2">
                          Select Available Vehicle
                        </label>
                        <select
                          required
                          value={targetVehicleId}
                          onChange={(e) => setTargetVehicleId(e.target.value)}
                          className="w-full px-4 py-2.5 bg-white border border-[#E2E8F0] rounded-lg text-[#0F172A] text-sm focus:outline-none focus:border-blue-600 transition"
                        >
                          {availableVehicles.length === 0 ? (
                            <option value="">No vehicles available on this date</option>
                          ) : (
                            availableVehicles.map((v) => (
                              <option key={v.id} value={v.id}>
                                {v.vehicleNumber} - {v.model} ({v.vehicleType})
                              </option>
                            ))
                          )}
                        </select>

                        {/* Mismatch Warning alert */}
                        {vehicleTypeMismatch && (
                          <div className="mt-2.5 p-3 bg-amber-50 border border-amber-200 rounded-lg text-amber-800 text-[11px] font-semibold flex items-center gap-2">
                            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4 text-amber-600 shrink-0">
                              <path fillRule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-8-5a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 5zm0 9a1 1 0 100-2 1 1 0 000 2z" clipRule="evenodd" />
                            </svg>
                            <span>
                              Vehicle type mismatch! Requested: {selectedBookingForAssign.vehicleTypeRequired}, selected is: {selectedVehicleObj.vehicleType}.
                            </span>
                          </div>
                        )}
                      </div>
                    </>
                  ) : (
                    <div className="space-y-4 bg-blue-50/60 border border-blue-100 p-4 rounded-xl">
                      <h4 className="text-xs font-bold text-blue-900 uppercase tracking-wider flex items-center gap-1.5">
                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4 text-blue-600 shrink-0">
                          <path d="M8 16.5a1.5 1.5 0 11-3 0 1.5 1.5 0 013 0zM15 16.5a1.5 1.5 0 11-3 0 1.5 1.5 0 013 0z" />
                          <path d="M3 4a1 1 0 00-1 1v10a1 1 0 001 1h1.05a2.5 2.5 0 014.9 0h2.1a2.5 2.5 0 014.9 0H17a1 1 0 001-1v-5l-2-4H3z" />
                        </svg>
                        <span>Manual / Vendor Cab Entry</span>
                      </h4>

                      <div>
                        <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-1.5">
                          Driver Name *
                        </label>
                        <input
                          type="text"
                          required
                          placeholder="e.g. Ramesh Kumar"
                          value={manualDriverName}
                          onChange={(e) => setManualDriverName(e.target.value)}
                          className="w-full px-4 py-2 bg-white border border-[#E2E8F0] rounded-lg text-sm text-[#0F172A] focus:outline-none focus:border-blue-600 transition"
                        />
                      </div>

                      <div>
                        <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-1.5">
                          Driver Phone Number / Mobile
                        </label>
                        <input
                          type="text"
                          placeholder="e.g. 9812345678"
                          value={manualDriverMobile}
                          onChange={(e) => setManualDriverMobile(e.target.value)}
                          className="w-full px-4 py-2 bg-white border border-[#E2E8F0] rounded-lg text-sm text-[#0F172A] focus:outline-none focus:border-blue-600 transition"
                        />
                      </div>

                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-1.5">
                            Car Group / Vehicle Type
                          </label>
                          <select
                            value={manualVehicleType}
                            onChange={(e) => setManualVehicleType(e.target.value)}
                            className="w-full px-3 py-2 bg-white border border-[#E2E8F0] rounded-lg text-sm text-[#0F172A] focus:outline-none focus:border-blue-600 transition"
                          >
                            {companyCarGroups.length > 0 ? (
                              Array.from(new Set([...companyCarGroups, manualVehicleType].filter(Boolean))).map((name) => (
                                <option key={name} value={name}>
                                  {name}
                                </option>
                              ))
                            ) : (
                              <>
                                <option value="Sedan">Sedan</option>
                                <option value="SUV">SUV</option>
                                <option value="MUV">MUV</option>
                                <option value="Luxury">Luxury</option>
                                <option value="CRYSTA">CRYSTA</option>
                                <option value="Tempo Traveller">Tempo Traveller</option>
                                <option value="Bus">Bus</option>
                              </>
                            )}
                          </select>
                        </div>

                        <div>
                          <label className="block text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-1.5">
                            Cab Number *
                          </label>
                          <input
                            type="text"
                            required
                            placeholder="e.g. DL 01 AB 1234"
                            value={manualVehicleNumber}
                            onChange={(e) => setManualVehicleNumber(e.target.value)}
                            className="w-full px-3 py-2 bg-white border border-[#E2E8F0] rounded-lg text-sm text-[#0F172A] font-mono focus:outline-none focus:border-blue-600 transition"
                          />
                        </div>
                      </div>
                    </div>
                  )}
                </form>
              )}
            </div>

            <div className="mt-8 border-t border-[#E2E8F0] pt-4 flex gap-3">
              <button
                type="button"
                onClick={() => setIsAssignDrawerOpen(false)}
                className="w-1/2 py-2.5 bg-white border border-[#E2E8F0] text-[#64748B] hover:text-[#0F172A] rounded-lg text-sm transition font-medium"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleAssignSubmit}
                disabled={assigningSubmitting || loadingResources || (assignMode === 'REGISTERED' && (availableDrivers.length === 0 || availableVehicles.length === 0))}
                className="w-1/2 py-2.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-lg text-sm transition font-semibold flex items-center justify-center shadow-sm"
              >
                {assigningSubmitting ? 'Dispatching...' : 'Dispatch Assignment'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Booking Modal */}
      {deletingBooking && (
        <div
          onClick={() => setDeletingBooking(null)}
          className="fixed inset-0 bg-slate-900/60 z-[99999] flex items-center justify-center p-4 min-h-screen overflow-y-auto"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl max-w-md w-full p-6 space-y-4 shadow-2xl border border-slate-200 relative z-[100000]"
          >
            <div className="flex items-center gap-3">
              <div className="p-3 bg-red-50 text-red-600 rounded-xl border border-red-100">
                <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0" />
                </svg>
              </div>
              <div>
                <h3 className="text-base font-bold text-slate-800">Delete Booking</h3>
                <p className="text-xs text-slate-500 font-mono">{deletingBooking.bookingNumber}</p>
              </div>
            </div>
            <p className="text-xs text-slate-600 leading-relaxed">
              Are you sure you want to delete booking <strong className="text-slate-800 font-mono">{deletingBooking.bookingNumber}</strong>? This action will cancel associated assignments and duty slips.
            </p>
            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setDeletingBooking(null)}
                className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isDeletingBooking}
                onClick={async () => {
                  setIsDeletingBooking(true);
                  try {
                    await api.request(`/bookings/${deletingBooking.id}`, { method: 'DELETE' });
                    setDeletingBooking(null);
                    fetchBookings();
                  } catch (err) {
                    alert(getErrorMessage(err, 'Failed to delete booking.'));
                  } finally {
                    setIsDeletingBooking(false);
                  }
                }}
                className="px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg transition flex items-center gap-1.5 cursor-pointer shadow-sm"
              >
                {isDeletingBooking ? 'Deleting...' : 'Delete Booking'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
