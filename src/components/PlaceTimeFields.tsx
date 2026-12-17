import { useState } from 'react';
import { LocationPicker } from './LocationPicker';

/**
 * "Getting there and timing": the meeting point, times, duration, road notes and return point
 * that partners (such as Kivu Ride) read through the API to bundle a ride with a visit.
 * Every field is optional. The database checks the same rules (migration 20261218100000).
 */

export interface MeetingPoint {
  name?: string | null;
  lat: number;
  lng: number;
  directions?: string | null;
}

export interface Access {
  needs_4x4?: boolean | null;
  vehicle_entry?: 'allowed' | 'gate_drop_off' | 'fee' | null;
  notes?: string | null;
}

export interface PlaceTimeValue {
  meeting_point?: MeetingPoint | null;
  start_time?: string | null;
  session_times?: Record<string, string> | null;
  check_in_time?: string | null;
  check_out_time?: string | null;
  duration_hours?: number | null;
  access?: Access | null;
  return_same_place?: boolean;
  /** Attractions only: how to find the entrance. The place is the attraction's own pin. */
  meeting_directions?: string | null;
}

export type PlaceTimeKind = 'experience' | 'itinerary' | 'homestay' | 'program' | 'attraction';

/** Only the fields that belong to this kind, cleaned for saving. */
export function placeTimeFields(kind: PlaceTimeKind, v: PlaceTimeValue): Record<string, unknown> {
  const access = cleanAccess(v.access);
  const meeting = v.meeting_point && Number.isFinite(v.meeting_point.lat) && Number.isFinite(v.meeting_point.lng)
    ? {
        name: v.meeting_point.name?.trim() || null,
        lat: v.meeting_point.lat,
        lng: v.meeting_point.lng,
        directions: v.meeting_point.directions?.trim() || null,
      }
    : null;
  const time = (t?: string | null) => (t && /^([01]\d|2[0-3]):[0-5]\d$/.test(t) ? t : null);
  const hours = v.duration_hours && v.duration_hours > 0 ? v.duration_hours : null;
  const ret = v.return_same_place ?? true;
  if (kind === 'attraction') {
    return { meeting_directions: v.meeting_directions?.trim() || null, duration_hours: hours, access, return_same_place: ret };
  }
  if (kind === 'program') {
    return { meeting_point: meeting, start_time: time(v.start_time), access, return_same_place: ret };
  }
  if (kind === 'homestay') {
    return {
      meeting_point: meeting, check_in_time: time(v.check_in_time), check_out_time: time(v.check_out_time),
      access, return_same_place: ret,
    };
  }
  const sessions = Object.fromEntries(Object.entries(v.session_times || {}).filter(([, t]) => time(t)));
  return {
    meeting_point: meeting, start_time: time(v.start_time),
    session_times: Object.keys(sessions).length ? sessions : null,
    duration_hours: hours, access, return_same_place: ret,
  };
}

function cleanAccess(a?: Access | null): Access | null {
  if (!a) return null;
  const out: Access = {
    needs_4x4: typeof a.needs_4x4 === 'boolean' ? a.needs_4x4 : null,
    vehicle_entry: a.vehicle_entry || null,
    notes: a.notes?.trim() || null,
  };
  return out.needs_4x4 == null && !out.vehicle_entry && !out.notes ? null : out;
}

const SESSION_LABELS: Record<string, { label: string; fallback: string }> = {
  morning: { label: 'Morning session starts', fallback: '08:00' },
  midday: { label: 'Midday session starts', fallback: '12:00' },
  evening: { label: 'Evening session starts', fallback: '16:00' },
};

const input = 'w-full px-3 py-2 text-sm border border-neutral-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-neutral-900';
const label = 'block text-xs font-medium text-neutral-700 mb-1.5';

interface Props {
  kind: PlaceTimeKind;
  value: PlaceTimeValue;
  onChange: (next: PlaceTimeValue) => void;
  /** Experiences with several sessions a day: 'twice_daily' or 'three_daily'. */
  frequencyType?: string;
}

export function PlaceTimeFields({ kind, value, onChange, frequencyType }: Props) {
  const set = (patch: Partial<PlaceTimeValue>) => onChange({ ...value, ...patch });
  const access = value.access || {};
  const setAccess = (patch: Partial<Access>) => set({ access: { ...access, ...patch } });
  const [meetsElsewhere, setMeetsElsewhere] = useState(kind !== 'program' || !!value.meeting_point);
  const [pinLabel, setPinLabel] = useState(value.meeting_point?.name || '');
  const sessions = frequencyType === 'three_daily' ? ['morning', 'midday', 'evening']
    : frequencyType === 'twice_daily' ? ['morning', 'evening'] : [];

  return (
    <div className="space-y-4 rounded-xl border border-neutral-200 p-4">
      <div>
        <h5 className="text-sm font-medium text-neutral-900">Getting there and timing</h5>
        <p className="text-[11px] text-neutral-500 mt-0.5">
          Optional. Drivers use this to bring travelers to the right place on time.
        </p>
      </div>

      {/* ---- where ---- */}
      {kind === 'attraction' ? (
        <div>
          <label className={label}>Directions to the entrance</label>
          <textarea
            value={value.meeting_directions || ''}
            onChange={(e) => set({ meeting_directions: e.target.value })}
            maxLength={500}
            rows={2}
            className={input}
            placeholder="e.g., Gate 2, Akagera south entrance"
          />
          <p className="text-[11px] text-neutral-400 mt-1">The meeting point is the attraction's own pin.</p>
        </div>
      ) : (
        <>
          {kind === 'program' && (
            <label className="flex items-center gap-2 text-xs text-neutral-700">
              <input
                type="checkbox"
                checked={meetsElsewhere}
                onChange={(e) => {
                  setMeetsElsewhere(e.target.checked);
                  if (!e.target.checked) set({ meeting_point: null });
                }}
              />
              This program meets somewhere other than the attraction
            </label>
          )}
          {meetsElsewhere && (
            <>
              <div>
                <label className={label}>Meeting point</label>
                <LocationPicker
                  value={value.meeting_point ? { lat: value.meeting_point.lat, lng: value.meeting_point.lng, label: pinLabel || 'Pinned meeting point' } : null}
                  onChange={(loc) => {
                    setPinLabel(loc.label);
                    set({ meeting_point: { ...(value.meeting_point || {}), lat: loc.lat, lng: loc.lng, name: value.meeting_point?.name || loc.label } });
                  }}
                  placeholder="Search for where travelers meet the host..."
                />
                <p className="text-[11px] text-neutral-400 mt-1">Leave empty if travelers meet at the listing's location.</p>
              </div>
              {value.meeting_point && (
                <>
                  <div>
                    <label className={label}>Meeting point name</label>
                    <input
                      type="text"
                      value={value.meeting_point.name || ''}
                      maxLength={160}
                      onChange={(e) => set({ meeting_point: { ...value.meeting_point!, name: e.target.value } })}
                      className={input}
                      placeholder="e.g., Kinigi visitor centre"
                    />
                  </div>
                  <div>
                    <label className={label}>Directions</label>
                    <textarea
                      value={value.meeting_point.directions || ''}
                      maxLength={500}
                      rows={2}
                      onChange={(e) => set({ meeting_point: { ...value.meeting_point!, directions: e.target.value } })}
                      className={input}
                      placeholder="e.g., Gate 2, Akagera south entrance"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => { setPinLabel(''); set({ meeting_point: null }); }}
                    className="text-xs text-neutral-500 underline"
                  >
                    Remove meeting point
                  </button>
                </>
              )}
            </>
          )}
        </>
      )}

      {/* ---- when ---- */}
      {kind === 'homestay' ? (
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={label}>Check-in from</label>
            <input type="time" value={value.check_in_time || ''} onChange={(e) => set({ check_in_time: e.target.value || null })} className={input} />
          </div>
          <div>
            <label className={label}>Check-out by</label>
            <input type="time" value={value.check_out_time || ''} onChange={(e) => set({ check_out_time: e.target.value || null })} className={input} />
          </div>
        </div>
      ) : kind !== 'attraction' && sessions.length > 0 ? (
        <div className="grid grid-cols-2 gap-3">
          {sessions.map((s) => (
            <div key={s}>
              <label className={label}>{SESSION_LABELS[s].label}</label>
              <input
                type="time"
                value={value.session_times?.[s] || SESSION_LABELS[s].fallback}
                onChange={(e) => set({ session_times: { ...(value.session_times || {}), [s]: e.target.value } })}
                className={input}
              />
            </div>
          ))}
        </div>
      ) : kind !== 'attraction' ? (
        <div>
          <label className={label}>Start time</label>
          <input type="time" value={value.start_time || ''} onChange={(e) => set({ start_time: e.target.value || null })} className={input} />
        </div>
      ) : null}

      {(kind === 'experience' || kind === 'itinerary' || kind === 'attraction') && (
        <div>
          <label className={label}>{kind === 'attraction' ? 'A typical visit takes (hours)' : 'Duration (hours)'}</label>
          <input
            type="number"
            min="0.5"
            step="0.5"
            max={kind === 'attraction' ? 24 : 240}
            value={value.duration_hours ?? ''}
            onChange={(e) => set({ duration_hours: e.target.value === '' ? null : parseFloat(e.target.value) })}
            className={input}
            placeholder="e.g., 3"
          />
        </div>
      )}

      {/* ---- road ---- */}
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className={label}>Vehicles at the entrance</label>
          <select
            value={access.vehicle_entry || ''}
            onChange={(e) => setAccess({ vehicle_entry: (e.target.value || null) as Access['vehicle_entry'] })}
            className={input}
          >
            <option value="">Not set</option>
            <option value="allowed">Cars can drive in</option>
            <option value="gate_drop_off">Drop off at the gate</option>
            <option value="fee">Cars pay a fee to enter</option>
          </select>
        </div>
        <label className="flex items-center gap-2 text-xs text-neutral-700 mt-6">
          <input type="checkbox" checked={!!access.needs_4x4} onChange={(e) => setAccess({ needs_4x4: e.target.checked })} />
          The road needs a 4x4
        </label>
      </div>
      <div>
        <label className={label}>Road notes</label>
        <input
          type="text"
          value={access.notes || ''}
          maxLength={500}
          onChange={(e) => setAccess({ notes: e.target.value })}
          className={input}
          placeholder="e.g., Last 3 km on a dirt road, slippery when it rains"
        />
      </div>
      <label className="flex items-center gap-2 text-xs text-neutral-700">
        <input type="checkbox" checked={value.return_same_place ?? true} onChange={(e) => set({ return_same_place: e.target.checked })} />
        Travelers finish where they started
      </label>
    </div>
  );
}
