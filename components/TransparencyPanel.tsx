import { plural } from '../services/plural';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from 'lucide-react';
import { SETTINGS_LOCAL_UPDATED_AT_KEY, SETTINGS_UPDATED_AT_KEY, SETTINGS_VERSION_KEY, TRANSPARENCY_MAP_INVALIDATE_EVENT } from '../constants';
import { TAXONOMY_STORAGE_KEY } from '../data/researchTaxonomy';
import { TRANSPARENCY_LAYOUT } from '../data/transparencyLayout';
import { TRANSPARENCY_MAP_UPDATE_POLICY, TRANSPARENCY_TABLE_PERF, type TransparencyMapInvalidationDetail } from '../data/transparencyTable';
import { dispatchTransparencyMapInvalidate } from '../services/transparencyMapEvents';
import { buildTransparencyMapSnapshot } from '../services/transparencyMapStore';

type TransparencyPanelProps = {
  open: boolean;
  onClose: () => void;
};

const KEYBOARD_HELP_ID = 'transparency-map-keyboard-help';

const renderList = (items: React.ReactNode[], emptyLabel = '—') => {
  if (!items || items.length === 0) {
    return <span className="text-gray-500 print:text-gray-700">{emptyLabel}</span>;
  }
  if (items.length === 1) {
    return <span>{items[0]}</span>;
  }
  return (
    <ul className="list-disc pl-4 space-y-1">
      {items.map((item, index) => (
        <li key={index}>{item}</li>
      ))}
    </ul>
  );
};

export const TransparencyPanel: React.FC<TransparencyPanelProps> = ({ open, onClose }) => {
  const [mapData, setMapData] = useState(() => buildTransparencyMapSnapshot());
  const resolveScale = useCallback(() => {
    if (typeof window === 'undefined') {
      return TRANSPARENCY_LAYOUT.scale?.default ?? 0.8;
    }
    const width = window.innerWidth;
    const { mobile = 1, tablet = 0.9, default: desktop = 0.8 } = TRANSPARENCY_LAYOUT.scale ?? {};
    if (width <= 640) return mobile;
    if (width <= 1024) return tablet;
    return desktop;
  }, []);
  const [responsiveScale, setResponsiveScale] = useState(() => resolveScale());
  const rowRefs = useRef<Array<HTMLTableRowElement | null>>([]);
  const [activeRowIndex, setActiveRowIndex] = useState(0);
  const pendingRefreshRef = useRef<number | null>(null);
  const lastRefreshAtRef = useRef(0);

  const rows = mapData.rows;
  const counts = mapData.counts;

  const recomputeMap = useCallback((detail?: TransparencyMapInvalidationDetail) => {
    const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
    setMapData(buildTransparencyMapSnapshot());
    const end = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const elapsed = end - start;
    if (elapsed > TRANSPARENCY_MAP_UPDATE_POLICY.maxComputeMs) {
      console.warn('[TransparencyMap] recompute exceeded budget', { elapsedMs: Math.round(elapsed), detail });
    }
    lastRefreshAtRef.current = Date.now();
  }, []);

  const scheduleRefresh = useCallback((detail?: TransparencyMapInvalidationDetail) => {
    if (!open || typeof window === 'undefined') return;
    const now = Date.now();
    const elapsed = now - lastRefreshAtRef.current;
    const delay = elapsed < TRANSPARENCY_MAP_UPDATE_POLICY.throttleMs
      ? TRANSPARENCY_MAP_UPDATE_POLICY.throttleMs - elapsed
      : TRANSPARENCY_MAP_UPDATE_POLICY.debounceMs;

    if (pendingRefreshRef.current) {
      window.clearTimeout(pendingRefreshRef.current);
    }
    pendingRefreshRef.current = window.setTimeout(() => {
      pendingRefreshRef.current = null;
      recomputeMap(detail);
    }, delay);
  }, [open, recomputeMap]);

  useEffect(() => {
    if (!open) return;
    recomputeMap({
      source: 'panel-open',
      at: Date.now(),
      reason: 'panel opened',
      changes: ['taxonomy', 'settings']
    });
  }, [open, recomputeMap]);

  useEffect(() => {
    if (typeof window === 'undefined' || !open) return;
    const handleResize = () => {
      setResponsiveScale(resolveScale());
    };
    handleResize();
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
    };
  }, [open, resolveScale]);

  useEffect(() => {
    return () => {
      if (pendingRefreshRef.current && typeof window !== 'undefined') {
        window.clearTimeout(pendingRefreshRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handleInvalidate = (event: Event) => {
      const detail = (event as CustomEvent<TransparencyMapInvalidationDetail>).detail;
      scheduleRefresh(detail);
    };
    const handleStorage = (event: StorageEvent) => {
      if (!event.key) return;
      if (event.key === TAXONOMY_STORAGE_KEY) {
        dispatchTransparencyMapInvalidate({
          source: 'taxonomy-storage',
          reason: 'taxonomy storage updated',
          changes: ['taxonomy', 'vertical', 'subtopic', 'method', 'tactic', 'blueprint']
        });
        return;
      }
      if (
        event.key === SETTINGS_LOCAL_UPDATED_AT_KEY ||
        event.key === SETTINGS_UPDATED_AT_KEY ||
        event.key === SETTINGS_VERSION_KEY
      ) {
        dispatchTransparencyMapInvalidate({
          source: 'settings-storage',
          reason: 'settings storage updated',
          changes: ['settings']
        });
      }
    };

    window.addEventListener(TRANSPARENCY_MAP_INVALIDATE_EVENT, handleInvalidate as EventListener);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener(TRANSPARENCY_MAP_INVALIDATE_EVENT, handleInvalidate as EventListener);
      window.removeEventListener('storage', handleStorage);
    };
  }, [scheduleRefresh]);

  useEffect(() => {
    if (!mapData.integrity.ok) {
      console.warn('[TransparencyMap] integrity check failed', mapData.integrity);
    }
  }, [mapData.integrity]);

  useEffect(() => {
    if (activeRowIndex >= rows.length) {
      setActiveRowIndex(0);
    }
  }, [activeRowIndex, rows.length]);

  const scale = responsiveScale;
  const normalizedScale = Math.min(1, Math.max(TRANSPARENCY_LAYOUT.scale?.hardMin ?? 0.6, scale));
  const tableScaleStyle: React.CSSProperties = {
    transform: `scale(${normalizedScale})`,
    transformOrigin: 'top left',
    width: `${100 / normalizedScale}%`
  };
  const integrityLabel = !mapData.integrity.ok
    ? `Integrity warning: ${mapData.integrity.missingVerticals.length} ${plural(mapData.integrity.missingVerticals.length, 'vertical')}, ${mapData.integrity.missingSubtopics.length} ${plural(mapData.integrity.missingSubtopics.length, 'subtopic')} missing.`
    : null;
  const integrityDetail = !mapData.integrity.ok
    ? [
      mapData.integrity.missingVerticals.length > 0
        ? `Missing verticals: ${mapData.integrity.missingVerticals.join(', ')}`
        : null,
      mapData.integrity.missingSubtopics.length > 0
        ? `Missing subtopics: ${mapData.integrity.missingSubtopics.map((item) => `${item.verticalId}/${item.subtopicId}`).join(', ')}`
        : null
    ].filter(Boolean).join(' · ')
    : '';

  if (!open) return null;

  const isHighVolume = rows.length > TRANSPARENCY_TABLE_PERF.expectedMaxRows;
  const enableContentVisibility = rows.length >= TRANSPARENCY_TABLE_PERF.virtualizationThreshold;
  const rowStyle: React.CSSProperties | undefined = enableContentVisibility
    ? ({ contentVisibility: 'auto', containIntrinsicSize: `${TRANSPARENCY_TABLE_PERF.containIntrinsicRowSize}px` } as React.CSSProperties)
    : undefined;

  const focusRow = (index: number) => {
    const row = rowRefs.current[index];
    if (row) {
      row.focus();
    }
  };

  const handleRowKeyDown = (event: React.KeyboardEvent<HTMLTableRowElement>, index: number) => {
    const maxIndex = rows.length - 1;
    let nextIndex = index;

    switch (event.key) {
      case 'ArrowDown':
        nextIndex = Math.min(maxIndex, index + 1);
        break;
      case 'ArrowUp':
        nextIndex = Math.max(0, index - 1);
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = maxIndex;
        break;
      case 'PageDown':
        nextIndex = Math.min(maxIndex, index + 6);
        break;
      case 'PageUp':
        nextIndex = Math.max(0, index - 6);
        break;
      default:
        return;
    }

    event.preventDefault();
    setActiveRowIndex(nextIndex);
    focusRow(nextIndex);
  };

  return (
    <div className="fixed inset-0 bg-black/80 z-[105] flex items-center justify-center p-4 print:bg-white print:p-0 print:items-start">
      <div className="bg-cyber-gray border border-gray-700 rounded-lg w-[min(98vw,1700px)] h-[min(92vh,950px)] shadow-2xl relative overflow-hidden flex flex-col print:shadow-none print:border-gray-300 print:bg-white print:text-black">
        <div className="absolute top-0 left-0 w-full h-1 bg-cyber-blue print:hidden"></div>
        <div className="px-4 pt-4 pb-3 border-b border-gray-800 flex items-center justify-between gap-3 print:border-gray-300">
          <div>
            <h2 className="text-lg font-bold flex items-center gap-2 font-mono text-cyber-blue print:text-black">
              <Terminal className="w-4 h-4" /> TRANSPARENCY MAP
            </h2>
            <p className="text-[10px] text-gray-500 font-mono print:text-gray-700">
              {counts.verticals} verticals · {counts.fields} blueprint fields · {counts.subtopics} subtopics · {counts.methods} methods · {counts.tactics} tactics
            </p>
            {integrityLabel && (
              <p className="text-[10px] text-cyber-amber font-mono mt-1" title={integrityDetail}>
                {integrityLabel}
              </p>
            )}
          </div>
          <div className="flex items-center gap-3">
            {isHighVolume && (
              <div className="text-[10px] font-mono uppercase tracking-widest text-cyber-amber border border-cyber-amber/40 px-2 py-1 rounded">
                High Volume Mode
              </div>
            )}
            <button
              onClick={onClose}
              className="text-gray-500 hover:text-white text-lg leading-none print:hidden"
              aria-label="Close transparency panel"
            >
              ✕
            </button>
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-hidden">
          <p id={KEYBOARD_HELP_ID} className="sr-only">
            Use Up and Down arrow keys to move between rows, Home and End to jump to the first or last row, and Page Up or Page Down to
            move in larger steps.
          </p>
          <div className="h-full w-full overflow-auto">
            <div style={tableScaleStyle}>
              <table
                className="min-w-[1200px] w-full table-fixed border-collapse text-[14px] md:text-[15px] lg:text-[16px] leading-5 font-mono text-gray-200 print:text-gray-900"
                aria-label="Transparency Map"
                aria-describedby={KEYBOARD_HELP_ID}
              >
                <colgroup>
                  <col style={{ width: '16%' }} />
                  <col style={{ width: '16%' }} />
                  <col style={{ width: '16%' }} />
                  <col style={{ width: '28%' }} />
                  <col style={{ width: '12%' }} />
                  <col style={{ width: '12%' }} />
                </colgroup>
                <thead>
                  <tr className="text-[12px] md:text-[13px] uppercase tracking-widest">
                    {['Vertical', 'Blueprint Fields', 'Subtopics', 'Methods/Tactics', 'Seed Query', 'Hint Rules'].map((header) => (
                      <th
                        key={header}
                        scope="col"
                        className="sticky top-0 z-20 bg-gray-950/95 backdrop-blur border-b border-gray-800 px-3 py-2 text-left text-gray-400 print:bg-white print:text-gray-700 print:border-gray-300"
                      >
                        {header}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row, index) => (
                    <tr
                      key={row.id}
                      ref={(element) => {
                        rowRefs.current[index] = element;
                      }}
                      tabIndex={index === activeRowIndex ? 0 : -1}
                      onFocus={() => setActiveRowIndex(index)}
                      onKeyDown={(event) => handleRowKeyDown(event, index)}
                      className="border-b border-gray-800 even:bg-gray-900/40 focus:outline-none focus:ring-2 focus:ring-cyber-blue/50 print:border-gray-300 print:even:bg-gray-100"
                      style={rowStyle}
                    >
                      <th scope="row" className="align-top px-3 py-3 text-left font-semibold text-cyber-green print:text-black">
                        <div className="text-[13px] uppercase tracking-widest">{row.label}</div>
                        <div className="text-[11px] text-gray-500 print:text-gray-700">{row.id}</div>
                        {row.description && (
                          <div className="mt-1 text-[11px] text-gray-400 print:text-gray-700">{row.description}</div>
                        )}
                      </th>
                      <td className="align-top px-3 py-3">
                        {renderList(row.blueprintFields, 'No blueprint fields defined.')}
                      </td>
                      <td className="align-top px-3 py-3">
                        {renderList(row.subtopics, 'No subtopics defined.')}
                      </td>
                      <td className="align-top px-3 py-3">
                        {renderList(row.methods, 'No methods or tactics defined.')}
                      </td>
                      <td className="align-top px-3 py-3 text-cyber-blue print:text-black">
                        <span className="font-semibold">{row.seedQuery}</span>
                      </td>
                      <td className="align-top px-3 py-3">
                        {renderList(
                          row.hintRules.map((rule) => (
                            <span key={rule.id}>
                              {rule.signals}{' '}
                              <span className="text-gray-500 print:text-gray-700">({rule.id})</span>
                            </span>
                          )),
                          'No hint rules defined.'
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <div className="px-4 py-2 border-t border-gray-800 text-[10px] text-gray-500 font-mono flex flex-wrap gap-3 print:border-gray-300 print:text-gray-700">
          <span>Keyboard: ↑/↓ rows · Home/End jump · PgUp/PgDn step</span>
          <span>
            Rows: {rows.length} (expected ≤ {TRANSPARENCY_TABLE_PERF.expectedMaxRows}, optimization ≥ {TRANSPARENCY_TABLE_PERF.virtualizationThreshold})
          </span>
        </div>
      </div>
    </div>
  );
};
