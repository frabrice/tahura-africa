import { useState, useEffect } from 'react';
import { Card } from '../../components/Card';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../contexts/AuthContext';
import { PortalUser } from '../../lib/auth';
import { TransportRequestCard } from '../../components/TransportRequestCard';
import { RecordSettlementModal } from './manage/ManageInstitutionsTab';
import { Calendar, Users, X, Search, Car, Mail, Clock, Wallet, Plug, Phone, Timer } from 'lucide-react';

interface OpsBooking {
  id: string;
  booking_ref: string;
  traveler_name: string;
  traveler_email: string;
  booking_type: string;
  item_title: string;
  booking_date: string;
  guests: number;
  subtotal: number;
  service_fee: number;
  total_amount: number;
  status: string;
  payment_status: string;
  special_requests: string | null;
  host_id: string | null;
  guide_id: string | null;
  partner_id: string | null;
  institution_id: string | null;
  session: string | null;
  transport_requested: boolean;
  transport_id: string | null;
  created_at: string;
  // Partner API (Kivu Ride) bookings
  api_partner_id: string | null;
  external_reference: string | null;
  hold_expires_at: string | null;
  traveler_phone: string | null;
  charge_currency: string | null;
  charge_total: number | null;
  refund_percent: number | null;
  refund_amount_usd: number | null;
  refund_amount_charge: number | null;
  cancelled_by: string | null;
  cancellation_reason: string | null;
}

const BOOKING_COLS = 'id, booking_ref, traveler_name, traveler_email, booking_type, item_title, booking_date, guests, subtotal, service_fee, total_amount, status, payment_status, special_requests, host_id, guide_id, partner_id, institution_id, session, transport_requested, transport_id, created_at, api_partner_id, external_reference, hold_expires_at, traveler_phone, charge_currency, charge_total, refund_percent, refund_amount_usd, refund_amount_charge, cancelled_by, cancellation_reason';

/** Where a booking came from: the Tahura site, or a partner app through the API. */
function sourceLabel(b: Pick<OpsBooking, 'api_partner_id'>, partnerNames: Record<string, string>): string | null {
  if (!b.api_partner_id) return null;
  return partnerNames[b.api_partner_id] || 'Partner API';
}

const PAYMENT_STYLE: Record<string, string> = {
  paid: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  failed: 'bg-red-50 text-red-700 border-red-200',
  pending: 'bg-amber-50 text-amber-700 border-amber-200',
  none: 'bg-neutral-100 text-neutral-500 border-neutral-200',
};

/** Payment pill colour: a cancelled hold that was never paid is not a warning. */
const paymentStyle = (b: OpsBooking) =>
  paymentLabel(b) === 'Not paid' ? PAYMENT_STYLE.none : (PAYMENT_STYLE[b.payment_status] || PAYMENT_STYLE.pending);

/** Payment wording for Ops. A partner booking that is pending is a hold waiting for the partner's payment. */
function paymentLabel(b: OpsBooking): string {
  if (b.payment_status === 'paid') return 'Paid';
  if (b.payment_status === 'failed') return 'Failed';
  if (b.api_partner_id && b.status === 'cancelled') return 'Not paid';
  if (b.api_partner_id && b.hold_expires_at) return 'On hold';
  return 'Pending';
}

function SourcePill({ label, size = 'sm' }: { label: string; size?: 'sm' | 'md' }) {
  return (
    <span
      title="Booked through the partner API"
      className={`flex-shrink-0 inline-flex items-center gap-1 rounded-full font-sans font-medium bg-indigo-50 text-indigo-700 border border-indigo-200 ${
        size === 'md' ? 'text-xs px-2.5 py-1' : 'text-[10px] px-1.5 py-0.5'
      }`}
    >
      <Plug className={size === 'md' ? 'w-3 h-3' : 'w-2.5 h-2.5'} /> via {label}
    </span>
  );
}

function money(amount: number | null, currency: string | null): string {
  if (amount == null) return '—';
  const c = (currency || 'USD').toUpperCase();
  const digits = c === 'RWF' ? 0 : 2;
  return `${Number(amount).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${c}`;
}

const STATUS_STYLE: Record<string, string> = {
  confirmed: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  pending: 'bg-amber-50 text-amber-700 border-amber-200',
  completed: 'bg-sky-50 text-sky-700 border-sky-200',
  cancelled: 'bg-neutral-100 text-neutral-500 border-neutral-200',
};

const TYPE_STYLE: Record<string, string> = {
  experience: 'bg-orange-50 text-orange-700',
  homestay: 'bg-sky-50 text-sky-700',
  attraction: 'bg-teal-50 text-teal-700',
  itinerary: 'bg-amber-50 text-amber-700',
};

function InstitutionSettlementCard({ booking, institutionId }: { booking: OpsBooking; institutionId: string }) {
  const { user } = useAuth();
  const opsUser = user as PortalUser;
  const [loading, setLoading] = useState(true);
  const [institutionEarning, setInstitutionEarning] = useState(0);
  const [settledForBooking, setSettledForBooking] = useState(0);
  const [guides, setGuides] = useState<{ id: string; name: string }[]>([]);
  const [showSettleModal, setShowSettleModal] = useState(false);

  async function load() {
    setLoading(true);
    const [ledgerRes, settlementsRes, guidesRes] = await Promise.all([
      supabase.from('payout_ledger').select('institution_earning').eq('booking_id', booking.id).maybeSingle(),
      supabase.from('institution_settlements').select('amount').eq('booking_id', booking.id),
      supabase.from('guides').select('id, name').eq('portal_user_id', institutionId),
    ]);
    setInstitutionEarning(Number(ledgerRes.data?.institution_earning) || 0);
    setSettledForBooking((settlementsRes.data || []).reduce((s, r: any) => s + Number(r.amount || 0), 0));
    setGuides(guidesRes.data || []);
    setLoading(false);
  }

  useEffect(() => { load(); }, [booking.id]);

  if (loading) return null;
  const owed = Math.max(0, institutionEarning - settledForBooking);

  return (
    <div>
      <h4 className="text-xs font-semibold text-neutral-500 uppercase tracking-wide mb-3">Attraction Settlement</h4>
      <div className="bg-neutral-50 border border-neutral-200 rounded-xl p-4 flex items-center justify-between">
        <div>
          <div className="flex items-center gap-1.5 text-xs text-neutral-500 mb-1"><Wallet className="w-3.5 h-3.5" />Owed to attraction</div>
          <div className="text-lg font-bold text-neutral-900">${owed.toFixed(2)}</div>
          {settledForBooking > 0 && <div className="text-xs text-emerald-600 mt-0.5">${settledForBooking.toFixed(2)} already settled</div>}
        </div>
        <button
          onClick={() => setShowSettleModal(true)}
          disabled={owed <= 0}
          className="px-3 py-2 text-xs font-medium bg-neutral-900 text-white rounded-lg hover:bg-neutral-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
        >
          Mark Settled
        </button>
      </div>
      {showSettleModal && (
        <RecordSettlementModal
          institutionId={institutionId}
          guides={guides}
          maxAmount={owed}
          opsUserId={opsUser?.id || ''}
          bookingId={booking.id}
          onClose={() => setShowSettleModal(false)}
          onSaved={() => { setShowSettleModal(false); load(); }}
        />
      )}
    </div>
  );
}

function PartnerBookingCard({ booking, source }: { booking: OpsBooking; source: string }) {
  const holdLeft = booking.hold_expires_at && booking.payment_status !== 'paid' && booking.status !== 'cancelled'
    ? Math.round((new Date(booking.hold_expires_at).getTime() - Date.now()) / 60000)
    : null;
  const rows: { label: string; value: string; mono?: boolean }[] = [
    { label: 'Booked through', value: source },
    { label: `${source} reference`, value: booking.external_reference || '—', mono: true },
    { label: 'Charged to the traveler by ' + source, value: booking.charge_total != null ? money(booking.charge_total, booking.charge_currency) : '—' },
  ];
  if (holdLeft != null) {
    rows.push({ label: 'Hold', value: holdLeft > 0 ? `Expires in ${holdLeft} min if not paid` : 'Expired, waiting to be released' });
  }
  if (booking.status === 'cancelled') {
    rows.push({ label: 'Cancelled by', value: booking.cancelled_by === 'partner_api' ? source : (booking.cancelled_by || '—') });
    if (booking.cancellation_reason) rows.push({ label: 'Reason', value: booking.cancellation_reason });
    if (booking.refund_percent != null) {
      rows.push({
        label: 'Refund owed by ' + source,
        value: `${booking.refund_percent}% · ${money(booking.refund_amount_usd, 'USD')}${booking.refund_amount_charge != null && booking.charge_currency && booking.charge_currency !== 'USD' ? ` (${money(booking.refund_amount_charge, booking.charge_currency)})` : ''}`,
      });
    }
  }
  return (
    <div>
      <h4 className="text-xs font-semibold text-neutral-500 uppercase tracking-wide mb-3 flex items-center gap-1.5">
        <Plug className="w-3.5 h-3.5" /> Partner booking
      </h4>
      <div className="border border-indigo-200 bg-indigo-50/40 rounded-xl p-4 space-y-2">
        {rows.map(r => (
          <div key={r.label} className="flex justify-between gap-4 text-sm">
            <span className="text-neutral-600">{r.label}</span>
            <span className={`text-neutral-900 text-right ${r.mono ? 'font-mono text-xs' : ''}`}>{r.value}</span>
          </div>
        ))}
        <p className="text-xs text-neutral-500 pt-2 border-t border-indigo-100">
          {source} collects the traveler's money and pays Tahura in the weekly settlement. Traveler questions go to {source} first.
        </p>
      </div>
    </div>
  );
}

function BookingDetailDrawer({ booking, recipientName, recipientLabel, source, onClose }: {
  booking: OpsBooking; recipientName: string | null; recipientLabel: string; source: string | null; onClose: () => void;
}) {
  const initial = (booking.traveler_name || '?').charAt(0).toUpperCase();

  return (
    <>
      <div className="fixed inset-0 bg-black/30 z-40" onClick={onClose} />
      <div className="fixed right-0 top-0 h-full w-full max-w-2xl bg-white shadow-2xl z-50 flex flex-col">
        <div className="px-8 py-6 border-b border-neutral-200 bg-neutral-50">
          <div className="flex items-start justify-between">
            <div>
              <p className="text-xs font-mono text-neutral-500 mb-1">{booking.booking_ref}</p>
              <h3 className="text-xl font-semibold text-neutral-900">{booking.item_title}</h3>
            </div>
            <button onClick={onClose} className="p-2 -mt-1 -mr-1 hover:bg-neutral-200 rounded-lg transition-colors">
              <X className="w-5 h-5 text-neutral-500" />
            </button>
          </div>
          <div className="flex items-center gap-2 mt-4">
            <span className={`text-xs px-2.5 py-1 rounded-full font-medium border ${STATUS_STYLE[booking.status] || STATUS_STYLE.cancelled}`}>
              {booking.status.charAt(0).toUpperCase() + booking.status.slice(1)}
            </span>
            <span className={`text-xs px-2.5 py-1 rounded-full font-medium ${TYPE_STYLE[booking.booking_type] || 'bg-neutral-100 text-neutral-600'}`}>
              {booking.booking_type.charAt(0).toUpperCase() + booking.booking_type.slice(1)}
            </span>
            <span className={`text-xs px-2.5 py-1 rounded-full font-medium border ${paymentStyle(booking)}`}>
              {paymentLabel(booking)}
            </span>
            {booking.transport_requested && (
              <span className="flex items-center gap-1 text-xs px-2.5 py-1 rounded-full font-medium bg-teal-50 text-teal-700">
                <Car className="w-3 h-3" /> Transport
              </span>
            )}
            {source && <SourcePill label={source} size="md" />}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-8 py-6 space-y-6">
          <div className="grid grid-cols-2 gap-4">
            <div className="border border-neutral-200 rounded-xl p-4">
              <h4 className="text-xs font-semibold text-neutral-500 uppercase tracking-wide mb-3">Traveler</h4>
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-full bg-neutral-900 text-white flex items-center justify-center text-sm font-semibold flex-shrink-0">
                  {initial}
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-medium text-neutral-900 truncate">{booking.traveler_name}</p>
                  {booking.traveler_email && (
                    <div className="flex items-center gap-1 mt-0.5">
                      <Mail className="w-3 h-3 text-neutral-400 flex-shrink-0" />
                      <span className="text-xs text-neutral-500 truncate">{booking.traveler_email}</span>
                    </div>
                  )}
                  {booking.traveler_phone && (
                    <div className="flex items-center gap-1 mt-0.5">
                      <Phone className="w-3 h-3 text-neutral-400 flex-shrink-0" />
                      <span className="text-xs text-neutral-500 truncate">{booking.traveler_phone}</span>
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="border border-neutral-200 rounded-xl p-4">
              <h4 className="text-xs font-semibold text-neutral-500 uppercase tracking-wide mb-3">{recipientLabel}</h4>
              <p className="text-sm font-medium text-neutral-900">{recipientName || 'Unassigned'}</p>
            </div>
          </div>

          <div>
            <h4 className="text-xs font-semibold text-neutral-500 uppercase tracking-wide mb-3">Booking Info</h4>
            <div className="grid grid-cols-2 gap-3">
              <div className="flex items-center gap-2.5 border border-neutral-200 rounded-xl px-4 py-3">
                <Calendar className="w-4 h-4 text-neutral-400 flex-shrink-0" />
                <div className="min-w-0">
                  <p className="text-xs text-neutral-500">Date</p>
                  <p className="text-sm font-medium text-neutral-900 truncate">
                    {new Date(booking.booking_date).toLocaleDateString('en-US', { weekday: 'short', month: 'long', day: 'numeric' })}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2.5 border border-neutral-200 rounded-xl px-4 py-3">
                <Users className="w-4 h-4 text-neutral-400 flex-shrink-0" />
                <div className="min-w-0">
                  <p className="text-xs text-neutral-500">Guests</p>
                  <p className="text-sm font-medium text-neutral-900">{booking.guests}</p>
                </div>
              </div>
              {booking.session && (
                <div className="flex items-center gap-2.5 border border-neutral-200 rounded-xl px-4 py-3">
                  <Clock className="w-4 h-4 text-neutral-400 flex-shrink-0" />
                  <div className="min-w-0">
                    <p className="text-xs text-neutral-500">Session</p>
                    <p className="text-sm font-medium text-neutral-900 capitalize">{booking.session}</p>
                  </div>
                </div>
              )}
              <div className="flex items-center gap-2.5 border border-neutral-200 rounded-xl px-4 py-3">
                <Clock className="w-4 h-4 text-neutral-400 flex-shrink-0" />
                <div className="min-w-0">
                  <p className="text-xs text-neutral-500">Booked on</p>
                  <p className="text-sm font-medium text-neutral-900">
                    {new Date(booking.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                  </p>
                </div>
              </div>
            </div>
          </div>

          <div>
            <h4 className="text-xs font-semibold text-neutral-500 uppercase tracking-wide mb-3">Payment Summary</h4>
            <div className="bg-neutral-50 border border-neutral-200 rounded-xl p-5 space-y-2.5">
              <div className="flex justify-between text-sm">
                <span className="text-neutral-600">Subtotal</span>
                <span className="text-neutral-900">${Number(booking.subtotal).toFixed(2)}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-neutral-600">Service fee</span>
                <span className="text-neutral-900">${Number(booking.service_fee).toFixed(2)}</span>
              </div>
              <div className="flex justify-between text-base font-semibold pt-2.5 border-t border-neutral-200">
                <span className="text-neutral-900">Total</span>
                <span className="text-emerald-600">${Number(booking.total_amount).toFixed(2)}</span>
              </div>
            </div>
          </div>

          {source && <PartnerBookingCard booking={booking} source={source} />}

          {booking.booking_type === 'attraction' && booking.payment_status === 'paid' && booking.institution_id && (
            <InstitutionSettlementCard booking={booking} institutionId={booking.institution_id} />
          )}

          {booking.transport_requested && booking.transport_id && (
            <div>
              <h4 className="text-xs font-semibold text-neutral-500 uppercase tracking-wide mb-3">Transport</h4>
              <TransportRequestCard transportId={booking.transport_id} />
            </div>
          )}

          {booking.special_requests && (
            <div>
              <h4 className="text-xs font-semibold text-neutral-500 uppercase tracking-wide mb-3">Special Requests</h4>
              <p className="text-sm text-neutral-700 bg-amber-50 rounded-xl p-4 border border-amber-100 leading-relaxed">{booking.special_requests}</p>
            </div>
          )}
        </div>
      </div>
    </>
  );
}

export function BookingsPage() {
  const [bookings, setBookings] = useState<OpsBooking[]>([]);
  const [loading, setLoading] = useState(true);
  const [filterStatus, setFilterStatus] = useState<'all' | 'pending' | 'confirmed' | 'completed' | 'cancelled'>('all');
  const [transportOnly, setTransportOnly] = useState(false);
  const [sourceFilter, setSourceFilter] = useState<'all' | 'site' | 'partner'>('all');
  const [apiPartners, setApiPartners] = useState<Record<string, string>>({});
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<OpsBooking | null>(null);
  const [hosts, setHosts] = useState<Record<string, string>>({});
  const [guides, setGuides] = useState<Record<string, string>>({});
  const [partners, setPartners] = useState<Record<string, string>>({});
  const [institutions, setInstitutions] = useState<Record<string, string>>({});

  useEffect(() => { loadData(); }, []);

  async function loadData() {
    setLoading(true);
    // Every booking across the whole platform — Ops is the one place that
    // needs to see all of it at once, unlike Host/Guide/Partner's own scoped
    // views. Capped at 500 most recent for now; worth paginating once volume
    // grows past that.
    const { data } = await supabase
      .from('bookings')
      .select(BOOKING_COLS)
      .order('created_at', { ascending: false })
      .limit(500);
    const rows = (data || []) as OpsBooking[];
    setBookings(rows);

    // Partner names (Kivu Ride…) for bookings made through the partner API.
    // If the lookup fails, those bookings still show as "via Partner API".
    if (rows.some(r => r.api_partner_id)) {
      const { data: names } = await supabase.rpc('ops_api_partner_names');
      setApiPartners(Object.fromEntries(((names || []) as { id: string; name: string }[]).map(p => [p.id, p.name])));
    }

    const hostIds = [...new Set(rows.filter(r => r.host_id).map(r => r.host_id as string))];
    const guideIds = [...new Set(rows.filter(r => r.guide_id).map(r => r.guide_id as string))];
    const partnerIds = [...new Set(rows.filter(r => r.partner_id).map(r => r.partner_id as string))];
    const institutionIds = [...new Set(rows.filter(r => r.institution_id).map(r => r.institution_id as string))];

    const [hostsRes, guidesRes, partnersRes, institutionsRes] = await Promise.all([
      hostIds.length ? supabase.from('partner_hosts').select('id, name').in('id', hostIds) : Promise.resolve({ data: [] as { id: string; name: string }[] }),
      guideIds.length ? supabase.from('guides').select('id, name').in('id', guideIds) : Promise.resolve({ data: [] as { id: string; name: string }[] }),
      partnerIds.length ? supabase.from('portal_users').select('id, name').in('id', partnerIds) : Promise.resolve({ data: [] as { id: string; name: string }[] }),
      institutionIds.length ? supabase.from('institution_profiles').select('portal_user_id, name').in('portal_user_id', institutionIds) : Promise.resolve({ data: [] as { portal_user_id: string; name: string }[] }),
    ]);
    setHosts(Object.fromEntries((hostsRes.data || []).map((h: any) => [h.id, h.name])));
    setGuides(Object.fromEntries((guidesRes.data || []).map((g: any) => [g.id, g.name])));
    setPartners(Object.fromEntries((partnersRes.data || []).map((p: any) => [p.id, p.name])));
    setInstitutions(Object.fromEntries((institutionsRes.data || []).map((i: any) => [i.portal_user_id, i.name])));
    setLoading(false);
  }

  const recipientFor = (b: OpsBooking): { name: string | null; label: string } => {
    if (b.institution_id) return { name: institutions[b.institution_id] || null, label: 'Attraction' };
    if (b.guide_id) return { name: guides[b.guide_id] || null, label: 'Guide' };
    if (b.host_id) return { name: hosts[b.host_id] || null, label: 'Host' };
    if (b.partner_id) return { name: partners[b.partner_id] || null, label: 'Partner' };
    return { name: null, label: 'Recipient' };
  };

  const searchLower = search.trim().toLowerCase();
  const filtered = bookings
    .filter(b => filterStatus === 'all' || b.status === filterStatus)
    .filter(b => !transportOnly || b.transport_requested)
    .filter(b => sourceFilter === 'all' || (sourceFilter === 'partner' ? !!b.api_partner_id : !b.api_partner_id))
    .filter(b => !searchLower || [b.booking_ref, b.traveler_name, b.item_title, b.external_reference, b.traveler_phone]
      .some(s => s?.toLowerCase().includes(searchLower)));

  const transportCount = bookings.filter(b => b.transport_requested).length;
  const partnerCount = bookings.filter(b => b.api_partner_id).length;
  const partnerNamesShown = [...new Set(bookings.filter(b => b.api_partner_id).map(b => sourceLabel(b, apiPartners)))];
  const partnerTabLabel = partnerNamesShown.length === 1 ? `via ${partnerNamesShown[0]}` : 'Partner API';

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-lg font-semibold text-neutral-900">Bookings</h1>
        <p className="text-xs text-neutral-500 mt-0.5">Every booking across the platform — experiences, homestays, attractions, and journeys</p>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[220px] max-w-sm">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-neutral-400" />
          <input
            type="text"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search reference, traveler, phone, listing…"
            className="w-full pl-9 pr-3 py-2 text-xs border border-neutral-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-neutral-200 focus:border-neutral-400"
          />
        </div>
        <div className="flex gap-1 p-1 bg-neutral-100 rounded-xl">
          {(['all', 'pending', 'confirmed', 'completed', 'cancelled'] as const).map(status => (
            <button
              key={status}
              onClick={() => setFilterStatus(status)}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-all capitalize ${filterStatus === status ? 'bg-white text-neutral-900 shadow-sm' : 'text-neutral-500 hover:text-neutral-700'}`}
            >
              {status}
            </button>
          ))}
        </div>
        <button
          onClick={() => setTransportOnly(!transportOnly)}
          className={`flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border transition-colors ${
            transportOnly ? 'bg-teal-600 text-white border-teal-600' : 'bg-white text-neutral-600 border-neutral-300 hover:border-neutral-400'
          }`}
        >
          <Car className="w-3.5 h-3.5" />
          Transport Requested ({transportCount})
        </button>
        <div className="flex gap-1 p-1 bg-neutral-100 rounded-xl" role="group" aria-label="Where the booking came from">
          {([
            ['all', 'All sources'],
            ['site', 'Tahura site'],
            ['partner', `${partnerTabLabel} (${partnerCount})`],
          ] as const).map(([value, label]) => (
            <button
              key={value}
              onClick={() => setSourceFilter(value)}
              aria-pressed={sourceFilter === value}
              className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg transition-all ${sourceFilter === value ? 'bg-white text-neutral-900 shadow-sm' : 'text-neutral-500 hover:text-neutral-700'}`}
            >
              {value === 'partner' && <Plug className="w-3 h-3" />}
              {label}
            </button>
          ))}
        </div>
      </div>

      {loading ? (
        <div className="flex justify-center py-16">
          <div className="w-8 h-8 border-4 border-neutral-200 border-t-neutral-900 rounded-full animate-spin" />
        </div>
      ) : filtered.length === 0 ? (
        <Card className="p-10 text-center">
          <Calendar className="w-8 h-8 text-neutral-300 mx-auto mb-2" />
          <p className="text-sm text-neutral-400">No bookings match this filter</p>
        </Card>
      ) : (
        <Card>
          <table className="w-full">
            <thead>
              <tr className="border-b border-neutral-100">
                <th className="px-4 py-3 text-left text-xs font-medium text-neutral-500">Reference</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-neutral-500">Traveler</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-neutral-500">Listing</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-neutral-500">Date</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-neutral-500">Amount</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-neutral-500">Status</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-neutral-500">Payment</th>
                <th className="px-4 py-3 text-right text-xs font-medium text-neutral-500">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-100">
              {filtered.map(booking => {
                const source = sourceLabel(booking, apiPartners);
                return (
                <tr key={booking.id} onClick={() => setSelected(booking)} className="hover:bg-neutral-50 cursor-pointer">
                  <td className="px-4 py-3 text-xs text-neutral-500 font-mono">
                    <div>{booking.booking_ref}</div>
                    {source && <div className="mt-1"><SourcePill label={source} /></div>}
                  </td>
                  <td className="px-4 py-3 text-sm text-neutral-900">{booking.traveler_name}</td>
                  <td className="px-4 py-3 text-sm text-neutral-600">
                    <div className="flex items-center gap-2">
                      <span className="truncate max-w-[180px]">{booking.item_title}</span>
                      {booking.transport_requested && (
                        <span className="flex-shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium rounded-full bg-teal-100 text-teal-700">
                          <Car className="w-2.5 h-2.5" /> Transport
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-sm text-neutral-600">
                    {new Date(booking.booking_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                  </td>
                  <td className="px-4 py-3 text-sm text-neutral-900">${Number(booking.total_amount).toFixed(2)}</td>
                  <td className="px-4 py-3">
                    <span className={`inline-block px-2 py-0.5 text-xs rounded-full border ${STATUS_STYLE[booking.status] || STATUS_STYLE.cancelled}`}>
                      {booking.status.charAt(0).toUpperCase() + booking.status.slice(1)}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <span className={`inline-flex items-center gap-1 px-2 py-0.5 text-xs rounded-full border ${paymentStyle(booking)}`}>
                      {paymentLabel(booking) === 'On hold' && <Timer className="w-3 h-3" />}
                      {paymentLabel(booking)}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right">
                    <button
                      onClick={() => setSelected(booking)}
                      className="text-xs font-medium text-neutral-900 hover:text-neutral-600 transition-colors"
                    >
                      View
                    </button>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </Card>
      )}

      {selected && (() => {
        const { name, label } = recipientFor(selected);
        return <BookingDetailDrawer booking={selected} recipientName={name} recipientLabel={label} source={sourceLabel(selected, apiPartners)} onClose={() => setSelected(null)} />;
      })()}
    </div>
  );
}
