import React, { useEffect, useState } from 'react';
import { apiFetch } from '../services/apiClient';

type Status = { configured: boolean; census: boolean; fred: boolean; bls?: boolean };

/** Server-side data keys (held as Worker secrets; never sent to the browser). Missing keys are shown loudly. */
export const DataKeyStatus: React.FC = () => {
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    apiFetch('/api/places/status')
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then(setStatus)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);
  if (error) return <p className="text-[10px] text-red-400 font-mono" data-testid="data-key-status">Data key status unavailable ({error}).</p>;
  if (!status) return null;
  const line = (ok: boolean, okText: string, missingText: string) => (
    <div className={ok ? 'text-gray-400' : 'text-amber-300 font-semibold'}>{ok ? okText : missingText}</div>
  );
  return (
    <div className="text-[10px] font-mono space-y-0.5" data-testid="data-key-status">
      {line(status.configured, 'Google Places: key configured (local-business questions only; cost shown per run)', 'Google Places: NO API KEY CONFIGURED (set GOOGLE_PLACES_API_KEY on the Worker)')}
      {line(status.census, 'US Census (ACS): key configured', 'US Census (ACS): NEEDS KEY (set CENSUS_API_KEY on the Worker)')}
      {line(status.fred, 'FRED: key configured', 'FRED: NEEDS KEY (set FRED_API_KEY on the Worker); FRED data is not fetched')}
      {line(Boolean(status.bls), 'BLS: key configured (v2 API, full series)', 'BLS: NO KEY (set BLS_API_KEY on the Worker); requests go without a key, BLS may refuse them (HTTP 429) and returns only the latest 3 years')}
    </div>
  );
};
