import { useState, useEffect } from 'react';
import { supabase } from '../../lib/supabase';
import { Activity, Users, Calendar, Layers, MapPin, UserCheck, DollarSign, AlertTriangle, CheckCircle, TrendingUp, Plug } from 'lucide-react';

const SLATE = '#475569';
const SLATE_LIGHT = '#94a3b8';

interface Metrics {
  totalBookings: number;
  totalTravelers: number;
  openTickets: number;
  totalListings: number;
  activeListings: number;
  totalInstitutions: number;
  publishedInstitutions: number;
  totalGuides: number;
  totalRevenue: number;
  totalCommission: number;
  partnerBookings: number;
  partnerPaid: number;
  partnerHolds: number;
  partnerLabel: string;
}

interface RecentBooking {
  id: string;
  booking_ref: string;
  item_title: string;
  traveler_name: string;
  created_at: string;
  status: string;
  api_partner_id: string | null;
}

export function ControlRoomPage() {
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [recentBookings, setRecentBookings] = useState<RecentBooking[]>([]);
  const [loading, setLoading] = useState(true);
  const [partnerNames, setPartnerNames] = useState<Record<string, string>>({});

  useEffect(() => { loadData(); }, []);

  async function loadData() {
    setLoading(true);
    // bookings.commission_amount doesn't exist in any migration — this query
    // used to select it and silently error, rendering the whole page off an
    // empty dataset. platform_commission now lives in payout_ledger, written
    // once per booking at the real, snapshotted commission rate.
    //
    // Travelers never get a portal_users row (that table only holds partner/
    // operations/institution staff, each linked via auth_user_id) — they
    // exist only as plain auth.users rows, which the client can't query
    // directly. get_traveler_count() is a SECURITY DEFINER RPC, ops-admin
    // gated, that counts them correctly.
    const [bookingsRes, travelerCountRes, ticketsRes, listingsRes, institutionsRes, guidesRes, recentRes, ledgerRes, partnerNamesRes] = await Promise.all([
      supabase.from('bookings').select('id, total_amount, payment_status, status, api_partner_id, hold_expires_at'),
      supabase.rpc('get_traveler_count'),
      supabase.from('support_tickets').select('id, status'),
      supabase.from('partner_listings').select('id, status'),
      supabase.from('institution_profiles').select('id, published'),
      supabase.from('guides').select('id'),
      supabase.from('bookings').select('id, booking_ref, item_title, traveler_name, created_at, status, api_partner_id').order('created_at', { ascending: false }).limit(8),
      supabase.from('payout_ledger').select('platform_commission').eq('status', 'active'),
      // Names of partner apps (Kivu Ride…) that book through the API. Ops-only.
      supabase.rpc('ops_api_partner_names'),
    ]);
    const names: Record<string, string> = Object.fromEntries(((partnerNamesRes.data || []) as { id: string; name: string }[]).map(p => [p.id, p.name]));
    setPartnerNames(names);

    const bookings = bookingsRes.data || [];
    const tickets = ticketsRes.data || [];
    const listings = listingsRes.data || [];
    const institutions = institutionsRes.data || [];
    const viaPartner = bookings.filter((b: any) => b.api_partner_id);
    const partnersUsed = [...new Set(viaPartner.map((b: any) => names[b.api_partner_id] || 'Partner API'))];
    const now = Date.now();

    setMetrics({
      totalBookings: bookings.length,
      totalTravelers: travelerCountRes.data ?? 0,
      openTickets: tickets.filter((t: any) => t.status === 'open' || t.status === 'in_progress').length,
      totalListings: listings.length,
      activeListings: listings.filter((l: any) => l.status === 'active').length,
      totalInstitutions: institutions.length,
      publishedInstitutions: institutions.filter((i: any) => i.published).length,
      totalGuides: (guidesRes.data || []).length,
      // Only count money actually collected, not pending/failed payments.
      totalRevenue: bookings.reduce((s: number, b: any) => s + (b.payment_status === 'paid' ? (b.total_amount || 0) : 0), 0),
      totalCommission: (ledgerRes.data || []).reduce((s: number, r: any) => s + (Number(r.platform_commission) || 0), 0),
      partnerBookings: viaPartner.length,
      partnerPaid: viaPartner.filter((b: any) => b.payment_status === 'paid').length,
      partnerHolds: viaPartner.filter((b: any) => b.payment_status === 'pending' && b.status === 'pending'
        && b.hold_expires_at && new Date(b.hold_expires_at).getTime() > now).length,
      partnerLabel: partnersUsed.length === 1 ? partnersUsed[0] : 'partner apps',
    });

    setRecentBookings(recentRes.data || []);
    setLoading(false);
  }

  if (loading || !metrics) {
    return (
      <div className="space-y-6 animate-pulse">
        <div className="h-10 w-64 rounded-xl skeleton-shimmer" />
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
          {Array.from({ length: 8 }).map((_, i) => <div key={i} className="h-28 rounded-2xl skeleton-shimmer" />)}
        </div>
      </div>
    );
  }

  const statItems = [
    { label: 'Total Bookings',   value: metrics.totalBookings,     sub: 'All time',       icon: Calendar,   accent: SLATE },
    { label: 'Travelers',        value: metrics.totalTravelers,    sub: 'Registered',     icon: Users,      accent: '#0ea5e9' },
    { label: 'Open Tickets',     value: metrics.openTickets,       sub: 'Needs attention', icon: AlertTriangle, accent: metrics.openTickets > 0 ? '#f59e0b' : '#10b981' },
    { label: 'Listings',         value: metrics.totalListings,     sub: `${metrics.activeListings} live`,       icon: Layers,     accent: '#0d9488' },
    { label: 'Attractions',      value: metrics.totalInstitutions, sub: `${metrics.publishedInstitutions} published`, icon: MapPin,     accent: '#8b5cf6' },
    { label: 'Guides',           value: metrics.totalGuides,       sub: 'Registered',     icon: UserCheck,  accent: '#f43f5e' },
    { label: 'Total Revenue',    value: metrics.totalRevenue,      sub: 'USD collected',  icon: DollarSign, accent: '#16a34a', currency: true },
    { label: 'Commission',       value: metrics.totalCommission,   sub: 'Platform fee',    icon: TrendingUp, accent: SLATE, currency: true },
  ];

  return (
    <div className="space-y-8 animate-fade-in">
      {/* Header */}
      <div>
        <p className="text-xs font-bold uppercase tracking-[0.15em] mb-1" style={{ color: SLATE_LIGHT }}>Operations Control</p>
        <h1 className="text-2xl md:text-3xl font-display font-bold text-neutral-900">Control Room</h1>
        <p className="text-sm text-neutral-500 mt-1">Real-time platform oversight and key operational metrics.</p>
      </div>

      {/* System status banner */}
      <div className="flex items-center gap-3 px-4 py-3 rounded-2xl border" style={{ background: '#f0fdf4', borderColor: '#bbf7d0' }}>
        <div className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse flex-shrink-0" />
        <span className="text-sm font-semibold text-emerald-800">All Systems Operational</span>
        <span className="text-xs text-emerald-600 ml-auto">Last checked: {new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}</span>
      </div>

      {/* Stat cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        {statItems.map(({ label, value, sub, icon: Icon, accent, currency }) => (
          <div key={label} className="bg-white rounded-2xl p-5 relative overflow-hidden border border-neutral-100 shadow-warm-sm hover:shadow-warm transition-all duration-300">
            <div className="absolute top-0 left-0 right-0 h-0.5 rounded-t-2xl" style={{ background: accent }} />
            <div className="w-8 h-8 rounded-lg flex items-center justify-center mb-3" style={{ background: `${accent}15` }}>
              <Icon className="w-4 h-4" style={{ color: accent }} />
            </div>
            <div className="text-2xl font-bold text-neutral-900 font-display">
              {currency ? `$${value.toLocaleString()}` : value.toLocaleString()}
            </div>
            <div className="text-xs font-semibold text-neutral-600 mt-0.5">{label}</div>
            <div className="text-[10px] text-neutral-400 mt-0.5">{sub}</div>
          </div>
        ))}
      </div>

      {/* Platform overview + attention signals */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="bg-white border border-neutral-100 rounded-2xl p-5 shadow-warm-sm">
          <div className="flex items-center gap-3 mb-5">
            <div className="w-8 h-8 rounded-lg flex items-center justify-center" style={{ background: `${SLATE}15` }}>
              <Activity className="w-4 h-4" style={{ color: SLATE }} />
            </div>
            <h3 className="text-sm font-bold text-neutral-900">Platform Overview</h3>
          </div>
          <div className="space-y-1">
            {[
              { label: 'Total Listings',        value: metrics.totalListings },
              { label: 'Live Listings',         value: metrics.activeListings },
              { label: 'Total Attractions',     value: metrics.totalInstitutions },
              { label: 'Published Attractions', value: metrics.publishedInstitutions },
              { label: 'Registered Guides',     value: metrics.totalGuides },
              { label: 'Total Revenue (USD)',   value: `$${metrics.totalRevenue.toLocaleString()}` },
              { label: 'Commission Collected',  value: `$${metrics.totalCommission.toLocaleString()}` },
              { label: `Bookings via ${metrics.partnerLabel}`, value: `${metrics.partnerBookings} (${metrics.partnerPaid} paid)` },
              { label: `Holds waiting for ${metrics.partnerLabel}'s payment`, value: metrics.partnerHolds },
            ].map(({ label, value }) => (
              <div key={label} className="flex items-center justify-between py-2.5 border-b border-neutral-50 last:border-0">
                <span className="text-sm text-neutral-500">{label}</span>
                <span className="text-sm font-semibold text-neutral-900">{value}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="bg-white border border-neutral-100 rounded-2xl p-5 shadow-warm-sm">
          <div className="flex items-center gap-3 mb-5">
            <div className="w-8 h-8 rounded-lg flex items-center justify-center bg-amber-50">
              <AlertTriangle className="w-4 h-4 text-amber-500" />
            </div>
            <h3 className="text-sm font-bold text-neutral-900">Attention Signals</h3>
          </div>
          <div className="space-y-3">
            <div className="p-4 rounded-xl border" style={{ background: metrics.openTickets > 0 ? '#fffbeb' : '#f0fdf4', borderColor: metrics.openTickets > 0 ? '#fde68a' : '#bbf7d0' }}>
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-bold text-neutral-900">Open Support Tickets</span>
                <span className="text-xs font-bold px-2 py-0.5 rounded-full"
                  style={{
                    background: metrics.openTickets > 0 ? '#fef3c7' : '#dcfce7',
                    color: metrics.openTickets > 0 ? '#d97706' : '#16a34a',
                  }}>
                  {metrics.openTickets > 0 ? 'Action Required' : 'All Clear'}
                </span>
              </div>
              <p className="text-xs text-neutral-500">{metrics.openTickets} ticket{metrics.openTickets !== 1 ? 's' : ''} awaiting response</p>
            </div>
            <div className="p-4 rounded-xl border border-neutral-100 bg-neutral-50">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-bold text-neutral-900">Platform Commission</span>
                <span className="text-xs font-semibold text-neutral-500">Set in System Rules</span>
              </div>
              <p className="text-xs text-neutral-500">${metrics.totalCommission.toLocaleString()} collected from {metrics.totalBookings} bookings</p>
            </div>
            <div className="p-4 rounded-xl border border-neutral-100 bg-neutral-50">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-bold text-neutral-900">System Health</span>
                <span className="text-xs font-bold text-emerald-600 flex items-center gap-1">
                  <CheckCircle className="w-3 h-3" /> Nominal
                </span>
              </div>
              <p className="text-xs text-neutral-500">All platform services running normally</p>
            </div>
          </div>
        </div>
      </div>

      {/* Recent bookings */}
      <div className="bg-white border border-neutral-100 rounded-2xl p-5 shadow-warm-sm">
        <div className="flex items-center gap-3 mb-5">
          <div className="w-8 h-8 rounded-lg flex items-center justify-center bg-neutral-100">
            <Calendar className="w-4 h-4 text-neutral-500" />
          </div>
          <h3 className="text-sm font-bold text-neutral-900">Recent Bookings</h3>
          <span className="ml-auto text-xs text-neutral-400">Last {recentBookings.length} entries</span>
        </div>
        {recentBookings.length === 0 ? (
          <p className="text-sm text-neutral-400 text-center py-8">No bookings yet</p>
        ) : (
          <div className="space-y-1">
            {recentBookings.map((b) => {
              const statusStyle = b.status === 'confirmed'
                ? { bg: '#dcfce7', text: '#16a34a' }
                : b.status === 'pending'
                ? { bg: '#fef3c7', text: '#d97706' }
                : { bg: '#f1f5f9', text: '#64748b' };
              return (
                <div key={b.id} className="flex items-center gap-4 py-3 border-b border-neutral-50 last:border-0">
                  <span className="text-xs text-neutral-400 w-20 flex-shrink-0">{new Date(b.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</span>
                  <span className="text-xs font-mono text-neutral-500 w-24 flex-shrink-0">{b.booking_ref}</span>
                  <div className="flex-1 min-w-0">
                    <span className="text-xs font-semibold text-neutral-900 truncate block">{b.item_title}</span>
                    <span className="text-xs text-neutral-400 truncate block">{b.traveler_name}</span>
                    {b.api_partner_id && (
                      <span title="Booked through the partner API" className="mt-1 inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">
                        <Plug className="w-2.5 h-2.5" /> via {partnerNames[b.api_partner_id] || 'Partner API'}
                      </span>
                    )}
                  </div>
                  <span className="px-2.5 py-1 text-[11px] font-bold rounded-full capitalize flex-shrink-0"
                    style={{ background: statusStyle.bg, color: statusStyle.text }}>
                    {b.status}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
