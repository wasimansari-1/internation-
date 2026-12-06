import React, { useState, useEffect, useCallback } from 'react';
import axios from 'axios';
import {
  Activity,
  Cpu,
  Globe,
  RefreshCw,
  Server,
  ShieldAlert,
  SlidersHorizontal,
  Trash2,
  Users,
  Zap,
  Search,
  Layers,
} from 'lucide-react';

function getAdminHeaders() {
  const token =
    sessionStorage.getItem('admin_auth_token') ||
    localStorage.getItem('admin_auth_token') ||
    sessionStorage.getItem('client_user_token') ||
    localStorage.getItem('client_user_token') ||
    '';
  return token ? { 'x-admin-token': token, Authorization: `Bearer ${token}` } : {};
}

function LoadBar({ percent = 0, color = '#047857' }) {
  const clamped = Math.min(100, Math.max(0, Number(percent) || 0));
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 110 }}>
      <div
        style={{
          flex: 1,
          height: 7,
          borderRadius: 999,
          background: '#e2ece5',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            width: `${clamped}%`,
            height: '100%',
            background: color,
            borderRadius: 999,
            transition: 'width 0.3s ease',
          }}
        />
      </div>
      <span className="adm-mono" style={{ fontSize: 11, fontWeight: 700, minWidth: 40, textAlign: 'right' }}>
        {clamped.toFixed(1)}%
      </span>
    </div>
  );
}

export default function LoadAnalysisView({ showToast }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [search, setSearch] = useState('');
  const [endpointFilter, setEndpointFilter] = useState('ALL'); // 'ALL' | 'ACTIVE'

  const fetchAnalytics = useCallback(async (isManual = false) => {
    if (isManual) setRefreshing(true);
    try {
      const res = await axios.get('/api/admin/load-analytics?_t=' + Date.now(), {
        headers: getAdminHeaders(),
      });
      if (res.data?.success) {
        setData(res.data);
      }
    } catch (err) {
      if (isManual && showToast) {
        showToast('Load Analytics Error', err.response?.data?.error || err.message, 'error');
      }
    } finally {
      setLoading(false);
      if (isManual) setRefreshing(false);
    }
  }, [showToast]);

  useEffect(() => {
    fetchAnalytics(false);
    const timer = setInterval(() => fetchAnalytics(false), 3000);
    return () => clearInterval(timer);
  }, [fetchAnalytics]);

  const handleReset = async () => {
    setResetting(true);
    try {
      await axios.post('/api/admin/reset', {}, { headers: getAdminHeaders() });
      if (showToast) showToast('Counters Reset', 'Cluster load analytics reset cleanly.', 'success');
      await fetchAnalytics(true);
    } catch (err) {
      if (showToast) showToast('Reset Failed', err.message, 'error');
    } finally {
      setResetting(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="adm-card" style={{ padding: 32, textAlign: 'center', color: '#4a5b52', fontWeight: 700 }}>
        Loading Cluster &amp; Source Load Analysis...
      </div>
    );
  }

  const host = data?.host || {};
  const totals = data?.totals || {};
  const workers = data?.workers || [];
  const byIp = data?.byIp || [];
  const byDomain = data?.byDomain || [];
  const byEndpoint = data?.byEndpoint || [];
  const byCategory = data?.byCategory || [];

  const q = search.trim().toLowerCase();
  const filteredIps = q
    ? byIp.filter(
        (r) =>
          (r.ip || '').toLowerCase().includes(q) ||
          (r.partnerName || '').toLowerCase().includes(q) ||
          (r.lastDomain || '').toLowerCase().includes(q) ||
          (r.lastEndpoint || '').toLowerCase().includes(q),
      )
    : byIp;

  const filteredDomains = q
    ? byDomain.filter((d) => (d.domain || '').toLowerCase().includes(q))
    : byDomain;

  const filteredEndpointsBase =
    endpointFilter === 'ACTIVE' ? byEndpoint.filter((e) => (e.totalHits || 0) > 0) : byEndpoint;
  const filteredEndpoints = q
    ? filteredEndpointsBase.filter(
        (e) =>
          (e.endpoint || '').toLowerCase().includes(q) ||
          (e.category || '').toLowerCase().includes(q) ||
          (e.sources || []).some(
            (s) =>
              (s.ip || '').toLowerCase().includes(q) ||
              (s.partnerName || '').toLowerCase().includes(q) ||
              (s.domain || '').toLowerCase().includes(q),
          ),
      )
    : filteredEndpointsBase;

  const activeEndpointCount = byEndpoint.filter((e) => (e.totalHits || 0) > 0).length;
  const dist = data?.distributor || {};
  const totalSavedByDist = (dist.l1Hits || 0) + (dist.redisHits || 0) + (dist.coalescedHits || 0);
  const distTotalReads = totalSavedByDist + (dist.upstreamFetches || 0);
  const distEfficiency =
    distTotalReads > 0 ? ((totalSavedByDist / distTotalReads) * 100).toFixed(1) : '100.0';

  const topSourceIp = byIp[0];
  const topSourceDomain = byDomain[0];
  const byStatus = totals.byStatus || { '2xx': 0, '4xx': 0, '5xx': 0 };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* Action Toolbar */}
      <section
        className="adm-card"
        style={{
          padding: '14px 18px',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}
      >
        <div>
          <div style={{ fontSize: 15, fontWeight: 800, color: '#14241b', display: 'flex', alignItems: 'center', gap: 8 }}>
            <Activity size={18} style={{ color: '#047857' }} />
            <span>Live Load Attribution &amp; 8-Worker Cluster Monitor</span>
            <span
              className="adm-tag"
              style={{
                background: data?.clusterMode ? '#ecfdf5' : '#fef3c7',
                color: data?.clusterMode ? '#047857' : '#92400e',
                borderColor: data?.clusterMode ? '#a7f3d0' : '#fcd34d',
              }}
            >
              {data?.clusterMode ? `CLUSTER (${data.workerCount} WORKERS)` : 'SINGLE PROCESS'}
            </span>
          </div>
          <div style={{ fontSize: 12, color: '#4a5b52', marginTop: 3 }}>
            Dekhein kis IP, Partner, Domain, API Endpoint aur Cluster Worker par kitna load aa raha hai (auto-updates every 3s).
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <div style={{ position: 'relative' }}>
            <Search
              size={14}
              style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: '#64748b' }}
            />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter IP, domain, API..."
              style={{
                padding: '7px 10px 7px 30px',
                borderRadius: 7,
                border: '1px solid #cad7cf',
                fontSize: 12.5,
                outline: 'none',
                minWidth: 200,
              }}
            />
          </div>

          <button type="button" onClick={() => fetchAnalytics(true)} className="adm-btn" disabled={refreshing}>
            <RefreshCw size={14} className={refreshing ? 'adm-spin' : ''} />
            <span>{refreshing ? 'Refreshing...' : 'Refresh'}</span>
          </button>

          <button type="button" onClick={handleReset} className="adm-btn" disabled={resetting}>
            <Trash2 size={14} />
            <span>{resetting ? 'Resetting...' : 'Reset Load Stats'}</span>
          </button>
        </div>
      </section>

      {/* Redis + Pub/Sub Single-Origin Distributor Monitor */}
      <section
        className="adm-card"
        style={{
          padding: '14px 18px',
          background: dist.redisConnected ? '#f0fdf4' : '#fffbeb',
          borderColor: dist.redisConnected ? '#86efac' : '#fde68a',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 14,
        }}
      >
        <div>
          <div style={{ fontSize: 13.5, fontWeight: 800, color: '#14241b', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Zap size={16} style={{ color: dist.redisConnected ? '#047857' : '#d97706' }} />
            <span>Redis + Pub/Sub Real-Time Distributor</span>
            <span
              className="adm-tag"
              style={{
                background: dist.redisConnected ? '#047857' : '#d97706',
                color: '#ffffff',
                borderColor: 'transparent',
              }}
            >
              {dist.redisConnected
                ? dist.pubSubReady
                  ? 'REDIS + PUB/SUB LIVE'
                  : 'REDIS CONNECTED'
                : 'IPC FALLBACK'}
            </span>
          </div>
          <div style={{ fontSize: 11.5, color: '#334155', marginTop: 3 }}>
            Provider ke paas sirf <strong>1 single-user session</strong> request jaati hai — baaki saare clients ko L1 RAM (&lt;0.1ms) + Redis Pub/Sub se real-time distribute hota hai.
          </div>
        </div>

        <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 12 }}>
          <div>
            <span style={{ color: '#64748b' }}>Absorption:</span>{' '}
            <strong className="adm-mono" style={{ color: '#047857' }}>{distEfficiency}%</strong>
          </div>
          <div>
            <span style={{ color: '#64748b' }}>L1 + Coalesced:</span>{' '}
            <strong className="adm-mono">{totalSavedByDist.toLocaleString()}</strong>
          </div>
          <div>
            <span style={{ color: '#64748b' }}>Upstream Calls:</span>{' '}
            <strong className="adm-mono" style={{ color: '#0284c7' }}>{(dist.upstreamFetches || 0).toLocaleString()}</strong>
          </div>
          <div>
            <span style={{ color: '#64748b' }}>Pub/Sub Push/Recv:</span>{' '}
            <strong className="adm-mono">{dist.pubSubPublished || 0} / {dist.pubSubReceived || 0}</strong>
          </div>
          <div>
            <span style={{ color: '#64748b' }}>Hot Streams:</span>{' '}
            <strong className="adm-mono">{dist.activeHotStreams || 0}</strong>
          </div>
        </div>
      </section>

      {/* Top 4 Load KPI Cards */}
      <section className="adm-grid-4">
        <div className="adm-card adm-kpi">
          <div className="adm-kpi-top">
            <span className="adm-label">Total Cluster Traffic</span>
            <Zap size={16} style={{ color: '#059669' }} />
          </div>
          <div className="adm-kpi-value">
            {(totals.reqPerMinute || 0).toLocaleString()}
            <span className="adm-kpi-unit">req/min</span>
          </div>
          <div className="adm-kpi-sub">
            Total hits: <strong>{(totals.totalRequests || 0).toLocaleString()}</strong>
          </div>
          <div className="adm-kpi-footer" style={{ fontSize: 11 }}>
            <span style={{ color: '#059669', fontWeight: 700 }}>2xx: {byStatus['2xx'] || 0}</span>
            <span style={{ color: '#d97706', fontWeight: 700 }}>4xx: {byStatus['4xx'] || 0}</span>
            <span style={{ color: '#dc2626', fontWeight: 700 }}>5xx: {byStatus['5xx'] || 0}</span>
          </div>
        </div>

        <div className="adm-card adm-kpi">
          <div className="adm-kpi-top">
            <span className="adm-label">Cluster CPU &amp; Workers</span>
            <Cpu size={16} style={{ color: '#0284c7' }} />
          </div>
          <div className="adm-kpi-value" style={{ color: '#0f172a' }}>
            {totals.avgWorkerCpuPercent ?? 0}%
            <span className="adm-kpi-unit">avg worker</span>
          </div>
          <div className="adm-kpi-sub">
            Workers: <strong>{workers.length || data?.workerCount || 1}</strong> | Host Cores: <strong>{host.cpuCount || '-'}</strong>
          </div>
          <div className="adm-kpi-footer">
            <span>OS Load Avg</span>
            <span className="adm-mono" style={{ fontWeight: 700 }}>
              {(host.loadAvg || [0, 0, 0]).join(' / ')}
            </span>
          </div>
        </div>

        <div className="adm-card adm-kpi">
          <div className="adm-kpi-top">
            <span className="adm-label">Memory &amp; Upstream</span>
            <Server size={16} style={{ color: '#7c3aed' }} />
          </div>
          <div className="adm-kpi-value" style={{ color: '#4c1d95' }}>
            {totals.totalWorkerRssMb || 0}
            <span className="adm-kpi-unit">MB RSS</span>
          </div>
          <div className="adm-kpi-sub">
            Host RAM used: <strong>{host.usedMemPercent ?? 0}%</strong> ({host.freeMemMb || 0} MB free)
          </div>
          <div className="adm-kpi-footer">
            <span>Upstream Hits</span>
            <span style={{ fontWeight: 700 }}>{totals.upstreamRpm || 0} req/min</span>
          </div>
        </div>

        <div className="adm-card adm-kpi">
          <div className="adm-kpi-top">
            <span className="adm-label">Heaviest Load Source</span>
            <Users size={16} style={{ color: '#e11d48' }} />
          </div>
          <div className="adm-kpi-value" style={{ fontSize: 18, color: '#be123c', overflowWrap: 'anywhere' }}>
            {topSourceIp ? (topSourceIp.partnerName || topSourceIp.ip) : 'No Traffic Yet'}
          </div>
          <div className="adm-kpi-sub">
            {topSourceIp ? (
              <>
                IP: <strong className="adm-mono">{topSourceIp.ip}</strong> ({topSourceIp.sharePercent}% share, {topSourceIp.rpm} rpm)
              </>
            ) : (
              'API requests aate hi top source dikhega'
            )}
          </div>
          <div className="adm-kpi-footer">
            <span>Top Domain</span>
            <span style={{ fontWeight: 700 }}>{topSourceDomain ? `${topSourceDomain.domain} (${topSourceDomain.sharePercent}%)` : '-'}</span>
          </div>
        </div>
      </section>

      {/* 8-Worker Node Cluster Distribution */}
      <section className="adm-card adm-section" style={{ padding: 18 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 14, fontWeight: 800, display: 'flex', alignItems: 'center', gap: 7 }}>
              <Layers size={16} style={{ color: '#047857' }} />
              <span>Node Cluster Workers Load Distribution ({workers.length} Active)</span>
            </h3>
            <p style={{ margin: '3px 0 0', fontSize: 12, color: '#4a5b52' }}>
              Har worker process ka CPU %, RAM aur requests load — sirf 1 Leader worker upstream sockets hold karta hai.
            </p>
          </div>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
            gap: 10,
          }}
        >
          {workers.map((w) => {
            const workerReqShare =
              totals.totalRequests > 0
                ? Math.round(((w.totalRequests || 0) / totals.totalRequests) * 1000) / 10
                : 0;
            return (
              <div
                key={`${w.workerId}_${w.pid}`}
                style={{
                  border: w.isLeader ? '1.5px solid #059669' : '1px solid #cad7cf',
                  background: w.isLeader ? '#f0fdf4' : '#ffffff',
                  borderRadius: 9,
                  padding: '10px 12px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                  <span style={{ fontWeight: 800, fontSize: 12.5, color: '#14241b' }}>
                    Worker #{w.workerId}
                  </span>
                  <span
                    className="adm-tag"
                    style={{
                      fontSize: 10,
                      padding: '1px 6px',
                      background: w.isLeader ? '#047857' : '#e2e8f0',
                      color: w.isLeader ? '#ffffff' : '#334155',
                      borderColor: 'transparent',
                    }}
                  >
                    {w.isLeader ? 'SOCKET LEADER' : `PID ${w.pid}`}
                  </span>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, fontSize: 11.5, marginBottom: 6 }}>
                  <div>
                    <span style={{ color: '#64748b' }}>CPU:</span>{' '}
                    <strong className="adm-mono" style={{ color: w.cpuPercent > 70 ? '#dc2626' : '#0f172a' }}>
                      {w.cpuPercent}%
                    </strong>
                  </div>
                  <div>
                    <span style={{ color: '#64748b' }}>RAM:</span>{' '}
                    <strong className="adm-mono">{w.memoryRssMb} MB</strong>
                  </div>
                  <div>
                    <span style={{ color: '#64748b' }}>Rate:</span>{' '}
                    <strong className="adm-mono">{w.reqPerMinute} rpm</strong>
                  </div>
                  <div>
                    <span style={{ color: '#64748b' }}>Hits:</span>{' '}
                    <strong className="adm-mono">{(w.totalRequests || 0).toLocaleString()}</strong>
                  </div>
                </div>
                <LoadBar percent={workerReqShare} color={w.isLeader ? '#059669' : '#0284c7'} />
              </div>
            );
          })}
        </div>
      </section>

      {/* Load By Client IP / Partner */}
      <section className="adm-card adm-section" style={{ padding: 18 }}>
        <div style={{ marginBottom: 12 }}>
          <h3 style={{ margin: 0, fontSize: 14, fontWeight: 800, display: 'flex', alignItems: 'center', gap: 7 }}>
            <Users size={16} style={{ color: '#047857' }} />
            <span>Load By Client IP &amp; Whitelisted Partner ({filteredIps.length})</span>
          </h3>
          <p style={{ margin: '3px 0 0', fontSize: 12, color: '#4a5b52' }}>
            Kis IP ya Partner server se kitna % load, req/min aur latency aa rahi hai.
          </p>
        </div>

        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>Client IP</th>
                <th>Partner / Origin</th>
                <th>Auth</th>
                <th>Req/Min</th>
                <th>Total Hits</th>
                <th>Load Share</th>
                <th>Avg Latency</th>
                <th>Errors / Blocked</th>
                <th>Last Endpoint</th>
              </tr>
            </thead>
            <tbody>
              {filteredIps.length === 0 ? (
                <tr>
                  <td colSpan={9} className="adm-table-empty">
                    No IP load data recorded yet. Jaise hi API traffic aayega, yahan breakdown dikhega.
                  </td>
                </tr>
              ) : (
                filteredIps.map((row) => (
                  <tr key={row.ip}>
                    <td className="adm-mono" style={{ fontWeight: 700 }}>{row.ip}</td>
                    <td>
                      <div style={{ fontWeight: 700, color: '#14241b' }}>{row.partnerName || 'Public / Direct'}</div>
                      <div style={{ fontSize: 11, color: '#64748b' }}>{row.lastDomain || 'direct'}</div>
                    </td>
                    <td>
                      <span
                        className="adm-origin-pill"
                        style={{
                          background: row.blockedHits > 0 && row.blockedHits === row.totalHits ? '#fef2f2' : '#ecfdf5',
                          color: row.blockedHits > 0 && row.blockedHits === row.totalHits ? '#dc2626' : '#047857',
                          borderColor: row.blockedHits > 0 && row.blockedHits === row.totalHits ? '#fecaca' : '#a7f3d0',
                        }}
                      >
                        {row.authMethod || 'DIRECT'}
                      </span>
                    </td>
                    <td className="adm-mono" style={{ fontWeight: 800, color: '#047857' }}>{row.rpm}</td>
                    <td className="adm-mono">{row.totalHits.toLocaleString()}</td>
                    <td>
                      <LoadBar percent={row.sharePercent} color={row.sharePercent > 40 ? '#e11d48' : '#047857'} />
                    </td>
                    <td className="adm-mono">{row.avgLatencyMs} ms</td>
                    <td className="adm-mono" style={{ color: row.errorHits || row.blockedHits ? '#dc2626' : '#64748b' }}>
                      {row.errorHits} err / {row.blockedHits} blk
                    </td>
                    <td className="adm-mono adm-endpoint-cell" title={row.lastEndpoint}>
                      {row.lastEndpoint || '-'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Load By Domain & Category (2-Column) */}
      <div className="adm-grid-2">
        <section className="adm-card adm-section" style={{ padding: 18 }}>
          <h3 style={{ margin: '0 0 10px', fontSize: 14, fontWeight: 800, display: 'flex', alignItems: 'center', gap: 7 }}>
            <Globe size={16} style={{ color: '#0284c7' }} />
            <span>Load By Domain / Origin ({filteredDomains.length})</span>
          </h3>
          <div className="adm-table-wrap">
            <table className="adm-table" style={{ minWidth: 460 }}>
              <thead>
                <tr>
                  <th>Domain / Host</th>
                  <th>Req/Min</th>
                  <th>Hits</th>
                  <th>Unique IPs</th>
                  <th>Load Share</th>
                </tr>
              </thead>
              <tbody>
                {filteredDomains.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="adm-table-empty">No domain load recorded yet.</td>
                  </tr>
                ) : (
                  filteredDomains.map((d) => (
                    <tr key={d.domain}>
                      <td style={{ fontWeight: 700 }}>{d.domain}</td>
                      <td className="adm-mono" style={{ fontWeight: 800, color: '#0284c7' }}>{d.rpm}</td>
                      <td className="adm-mono">{d.totalHits.toLocaleString()}</td>
                      <td className="adm-mono">{d.uniqueIpCount || 0}</td>
                      <td><LoadBar percent={d.sharePercent} color="#0284c7" /></td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="adm-card adm-section" style={{ padding: 18 }}>
          <h3 style={{ margin: '0 0 10px', fontSize: 14, fontWeight: 800, display: 'flex', alignItems: 'center', gap: 7 }}>
            <SlidersHorizontal size={16} style={{ color: '#7c3aed' }} />
            <span>Load By API Category ({byCategory.length})</span>
          </h3>
          <div className="adm-table-wrap">
            <table className="adm-table" style={{ minWidth: 420 }}>
              <thead>
                <tr>
                  <th>Category</th>
                  <th>Req/Min</th>
                  <th>Hits</th>
                  <th>Avg Latency</th>
                  <th>Load Share</th>
                </tr>
              </thead>
              <tbody>
                {byCategory.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="adm-table-empty">No category traffic recorded yet.</td>
                  </tr>
                ) : (
                  byCategory.map((c) => (
                    <tr key={c.category}>
                      <td style={{ fontWeight: 700, textTransform: 'uppercase', fontSize: 11.5 }}>{c.category}</td>
                      <td className="adm-mono" style={{ fontWeight: 800, color: '#7c3aed' }}>{c.rpm}</td>
                      <td className="adm-mono">{c.totalHits.toLocaleString()}</td>
                      <td className="adm-mono">{c.avgLatencyMs} ms</td>
                      <td><LoadBar percent={c.sharePercent} color="#7c3aed" /></td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {/* All API Endpoints & Per-Endpoint Source Breakdown */}
      <section className="adm-card adm-section" style={{ padding: 18 }}>
        <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 14, fontWeight: 800, display: 'flex', alignItems: 'center', gap: 7 }}>
              <ShieldAlert size={16} style={{ color: '#d97706' }} />
              <span>All API Endpoints &amp; Source Attribution ({filteredEndpoints.length})</span>
            </h3>
            <p style={{ margin: '3px 0 0', fontSize: 12, color: '#4a5b52' }}>
              Har endpoint ka load, hits/min aur kis Client IP / Partner / Domain se kitne hits aa rahe hain.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              onClick={() => setEndpointFilter('ALL')}
              className="adm-btn"
              style={{
                background: endpointFilter === 'ALL' ? '#047857' : '#ffffff',
                color: endpointFilter === 'ALL' ? '#ffffff' : '#334155',
                borderColor: endpointFilter === 'ALL' ? '#047857' : '#cbd5e1',
              }}
            >
              All Endpoints ({byEndpoint.length})
            </button>
            <button
              type="button"
              onClick={() => setEndpointFilter('ACTIVE')}
              className="adm-btn"
              style={{
                background: endpointFilter === 'ACTIVE' ? '#047857' : '#ffffff',
                color: endpointFilter === 'ACTIVE' ? '#ffffff' : '#334155',
                borderColor: endpointFilter === 'ACTIVE' ? '#047857' : '#cbd5e1',
              }}
            >
              Active Only ({activeEndpointCount})
            </button>
          </div>
        </div>

        <div className="adm-table-wrap">
          <table className="adm-table" style={{ minWidth: 840 }}>
            <thead>
              <tr>
                <th>API Route</th>
                <th>Category</th>
                <th>Req/Min</th>
                <th>Total Hits</th>
                <th>Load Share</th>
                <th>Kis Se Hit Aa Rha Hai (Sources)</th>
                <th>Avg / Max Latency</th>
                <th>Errors</th>
              </tr>
            </thead>
            <tbody>
              {filteredEndpoints.length === 0 ? (
                <tr>
                  <td colSpan={8} className="adm-table-empty">No matching API routes found.</td>
                </tr>
              ) : (
                filteredEndpoints.map((ep) => (
                  <tr key={`${ep.method}_${ep.endpoint}`} style={{ opacity: ep.totalHits > 0 ? 1 : 0.7 }}>
                    <td className="adm-mono" style={{ fontWeight: 700 }}>
                      <span className="adm-method">{ep.method}</span>
                      {ep.endpoint}
                    </td>
                    <td>{ep.category}</td>
                    <td className="adm-mono" style={{ fontWeight: 800, color: ep.rpm > 0 ? '#d97706' : '#94a3b8' }}>{ep.rpm}</td>
                    <td className="adm-mono" style={{ fontWeight: ep.totalHits > 0 ? 700 : 400 }}>{ep.totalHits.toLocaleString()}</td>
                    <td><LoadBar percent={ep.sharePercent} color="#d97706" /></td>
                    <td style={{ fontSize: 11.5 }}>
                      {ep.sources && ep.sources.length > 0 ? (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                          {ep.sources.slice(0, 4).map((s) => (
                            <span
                              key={`${s.ip}_${s.domain}`}
                              className="adm-origin-pill"
                              style={{ background: '#f8fafc', color: '#0f172a', borderColor: '#cbd5e1' }}
                            >
                              {s.partnerName || s.ip} ({s.domain}): <strong>{s.hits}</strong>
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span style={{ color: '#94a3b8' }}>Idle (0 hits)</span>
                      )}
                    </td>
                    <td className="adm-mono">{ep.avgLatencyMs} / {ep.maxLatencyMs} ms</td>
                    <td className="adm-mono" style={{ color: ep.errorHits ? '#dc2626' : '#64748b' }}>
                      {ep.errorHits}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
