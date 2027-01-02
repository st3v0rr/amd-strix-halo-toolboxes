import { useCallback, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'

import { get } from '../api/client.js'
import { useEventStream } from '../api/sse.js'
import { PageHead } from '../components/Layout.jsx'
import { Sparkline, StatTile } from '../components/Sparkline.jsx'
import { connectionState, linkState } from '../components/status.js'
import { QueryState, Section, StateBadge } from '../components/ui.jsx'
import {
  formatBytes,
  formatDate,
  formatLinkSpeed,
  formatNumber,
  formatUptime,
  plural,
  shortImage,
} from '../components/format.js'
import { ServerModelCell, ServerNameCell } from './servers/ServerCells.jsx'
import { hostPortLabel } from './servers/endpoint.js'

const MAX_HISTORY = 300

/** Interface kinds as the server classifies them (see system/network.js). */
const NET_KIND = {
  thunderbolt: { label: 'USB4/TB', color: 'var(--accent)' },
  ethernet: { label: 'LAN', color: 'var(--info)' },
  usb: { label: 'USB', color: 'var(--info)' },
  wifi: { label: 'Wi-Fi', color: 'var(--info)' },
  virtual: { label: 'Virtual', color: 'var(--text-faint)' },
  other: { label: 'Other', color: 'var(--info)' },
}

/** Interface kinds where a missing carrier really does mean an unplugged cable. */
const CABLED = new Set(['ethernet', 'thunderbolt', 'usb'])

/**
 * What a link's state says in words.
 *
 * A missing carrier is "No cable" only where there is a cable to miss. On
 * Wi-Fi it means the radio is not associated with an access point, and on
 * anything else we cannot say what the cause is — so both read as plainly
 * not connected.
 */
function carrierLabel(iface) {
  if (iface.carrier !== false) return linkState(iface.operstate).label
  return CABLED.has(iface.kind) ? 'No cable' : 'Not connected'
}

export function Dashboard() {
  const [history, setHistory] = useState([])
  const [latest, setLatest] = useState(null)
  const [autostart, setAutostart] = useState(null)

  const onSnapshot = useCallback((data) => {
    setHistory(data.history ?? [])
    setLatest({ ...data, containers: data.containers })
    setAutostart(data.autostart ?? null)
  }, [])

  const onTick = useCallback((sample) => {
    setLatest(sample)
    setHistory((prev) => [...prev.slice(-(MAX_HISTORY - 1)), sample])
  }, [])

  const state = useEventStream('/system/events', {
    snapshot: onSnapshot,
    tick: onTick,
  })

  const servers = useQuery({
    queryKey: ['servers'],
    queryFn: () => get('/servers'),
    refetchInterval: 5000,
  })
  const images = useQuery({
    queryKey: ['images'],
    queryFn: () => get('/images'),
  })

  const gpu = latest?.gpu
  const cpu = latest?.cpu
  const memory = latest?.memory
  const disk = latest?.disk
  const updates = (images.data?.images ?? []).filter((i) => i.updateAvailable)

  const series = (pick) => history.map(pick)
  const percent = (n) => (n != null ? `${formatNumber(n)} %` : '–')

  return (
    <>
      <PageHead title="Overview" description="How busy the box is, and everything running on it.">
        <StateBadge state={connectionState(state)} />
      </PageHead>

      {updates.length > 0 ? (
        <div className="alert alert-info small">
          A newer build is available for {updates.map((i) => i.tag).join(', ')} —{' '}
          <Link to="/images">go to Images</Link>.
        </div>
      ) : null}

      {autostart?.failed?.length ? (
        <div className="alert alert-warn small">
          Autostart failed for {autostart.failed.map((f) => `“${f.name}” (${f.error})`).join('; ')}.
        </div>
      ) : null}

      {gpu ? (
        <div className="card-grid">
          <StatTile
            label="GPU load"
            value={percent(gpu.busyPercent)}
            values={series((s) => s.gpu?.busyPercent)}
            max={100}
          />
          <StatTile
            label="GTT used"
            value={gpu.gttUsed != null ? formatBytes(gpu.gttUsed) : '–'}
            secondary={gpu.gttTotal ? `of ${formatBytes(gpu.gttTotal)} budget` : null}
            values={series((s) => s.gpu?.gttUsed)}
            max={gpu.gttTotal ?? undefined}
            color="var(--info)"
          />
          <StatTile
            label="VRAM used"
            value={gpu.vramUsed != null ? formatBytes(gpu.vramUsed) : '–'}
            secondary={gpu.vramTotal ? `of ${formatBytes(gpu.vramTotal)}` : null}
            values={series((s) => s.gpu?.vramUsed)}
            max={gpu.vramTotal ?? undefined}
            color="var(--info)"
          />
          {gpu.temperatureC != null ? (
            <StatTile
              label="Temperature"
              value={`${formatNumber(gpu.temperatureC, { maximumFractionDigits: 0 })} °C`}
              secondary={
                gpu.powerW != null
                  ? `${formatNumber(gpu.powerW, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} W`
                  : null
              }
              values={series((s) => s.gpu?.temperatureC)}
              color="var(--warn)"
            />
          ) : null}
        </div>
      ) : (
        <div className="empty small">
          No AMD GPU found in sysfs, so the GPU tiles stay empty. That is normal on a development machine.
        </div>
      )}

      <div className="card-grid">
        <StatTile
          label="CPU"
          value={percent(cpu?.busyPercent)}
          secondary={
            cpu?.cores
              ? `${plural(cpu.cores, 'core')} · load ${formatNumber(cpu.load?.[0], { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
              : null
          }
          values={series((s) => s.cpu?.busyPercent)}
          max={100}
          color="var(--ok)"
        />
        <StatTile
          label="Memory"
          value={memory?.usedBytes != null ? formatBytes(memory.usedBytes) : '–'}
          secondary={memory?.totalBytes ? `of ${formatBytes(memory.totalBytes)}` : null}
          values={series((s) => s.memory?.usedBytes)}
          max={memory?.totalBytes ?? undefined}
          color="var(--ok)"
        />
        {disk ? (
          <StatTile
            label="Disk space"
            value={formatBytes(disk.usedBytes)}
            secondary={`${formatBytes(disk.availableBytes)} free of ${formatBytes(disk.totalBytes)}`}
            values={series((s) => s.disk?.usedBytes)}
            max={disk.totalBytes}
            color="var(--info)"
          />
        ) : null}
        {/* The host's, from /proc/uptime — not this app's process. */}
        <StatTile
          label="Uptime since boot"
          value={latest?.uptime ? formatUptime(latest.uptime) : '–'}
          secondary={bootedAt(latest)}
        />
      </div>

      <NetworkSection interfaces={latest?.network} history={history} />

      <Section
        title="Running servers"
        actions={
          <Link to="/servers" className="small">
            Show all
          </Link>
        }
      >
        <QueryState
          query={servers}
          isEmpty={(data) => !(data.servers ?? []).some((s) => s.running)}
          empty="No server is running."
        >
          {(data) => (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Model</th>
                    <th>Image</th>
                    <th className="num">Host port</th>
                    {/* As podman stats reports them, per container. */}
                    <th className="num">CPU (container)</th>
                    <th className="num">Memory (container)</th>
                  </tr>
                </thead>
                <tbody>
                  {data.servers
                    .filter((s) => s.running)
                    .map((server) => {
                      const stats = latest?.containers?.find((c) => c.name === server.name)
                      return (
                        <tr key={server.name}>
                          <ServerNameCell server={server} />
                          <ServerModelCell server={server} />
                          <td className="small">{shortImage(server.image)}</td>
                          <td className="num">{hostPortLabel(server)}</td>
                          <td className="num">{stats?.cpu ?? '–'}</td>
                          <td className="num">{stats?.memory ?? '–'}</td>
                        </tr>
                      )
                    })}
                </tbody>
              </table>
            </div>
          )}
        </QueryState>
      </Section>
    </>
  )
}

/** When the box last booted: the sample's time minus its uptime. */
function bootedAt(sample) {
  if (!sample?.uptime || !sample.at) return null
  const at = new Date(sample.at).getTime() - sample.uptime * 1000
  return Number.isFinite(at) ? `Booted ${formatDate(new Date(at).toISOString())}` : null
}

/**
 * Throughput per network interface.
 *
 * Whatever the kernel currently lists is what appears here — plugging a USB4
 * cable into a second Strix Halo box adds a `thunderbolt0` row on the next
 * tick, without anything in this file knowing about it. Virtual interfaces
 * (container bridges, veth pairs, VPNs) are real but rarely interesting, so
 * they sit behind a toggle instead of pushing the physical links out of view.
 */
function NetworkSection({ interfaces, history }) {
  const [showVirtual, setShowVirtual] = useState(false)

  // null means there is no procfs to read at all (a development machine); an
  // empty list means the box genuinely has nothing but loopback.
  if (!interfaces) return null

  const virtual = interfaces.filter((n) => n.kind === 'virtual')
  const shown = showVirtual ? interfaces : interfaces.filter((n) => n.kind !== 'virtual')

  return (
    <Section
      title="Network"
      actions={
        virtual.length > 0 ? (
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowVirtual((v) => !v)}>
            {showVirtual ? 'Hide virtual' : `Show virtual (${virtual.length})`}
          </button>
        ) : null
      }
    >
      {shown.length === 0 ? (
        <p className="muted small">No interface found.</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Interface</th>
                <th>Link</th>
                <th className="num">Received</th>
                <th className="num">Sent</th>
                <th className="col-chart">Throughput</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((iface) => (
                <NetworkRow key={iface.name} iface={iface} history={history} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  )
}

function NetworkRow({ iface, history }) {
  const kind = NET_KIND[iface.kind] ?? NET_KIND.other
  const throughput = history.map((s) => {
    const sample = s.network?.find((n) => n.name === iface.name)
    if (!sample || sample.rxBytesPerSec == null || sample.txBytesPerSec == null) return null
    return sample.rxBytesPerSec + sample.txBytesPerSec
  })

  return (
    <tr>
      <td>
        <strong className="mono">{iface.name}</strong> <span className="badge">{kind.label}</span>
        <Addresses list={iface.addresses} />
      </td>
      <td className="small">
        {iface.operstate === 'up' ? (
          <span>{formatLinkSpeed(iface.speedMbit) ?? 'Connected'}</span>
        ) : (
          <span className="faint">{carrierLabel(iface)}</span>
        )}
        {iface.lanes ? <div className="small faint">{plural(iface.lanes, 'lane')}</div> : null}
        {iface.errors > 0 ? <div className="small text-danger">{plural(iface.errors, 'error')}</div> : null}
      </td>
      <RateCell perSec={iface.rxBytesPerSec} total={iface.rxBytes} />
      <RateCell perSec={iface.txBytesPerSec} total={iface.txBytes} />
      <td>
        <Sparkline values={throughput} color={kind.color} height={28} />
      </td>
    </tr>
  )
}

/**
 * The addresses of an interface, IPv4 first.
 *
 * A link with nothing but its kernel-invented address is the normal state of a
 * freshly plugged USB4 cable, and saying "No IP" there would send someone
 * looking for a hardware fault instead of for the missing configuration — so
 * that case is spelled out rather than swallowed.
 *
 * A machine on an IPv6 network collects a handful of v6 addresses it never
 * asked for, which would make one row four lines tall; past the third the rest
 * move into the tooltip.
 */
function Addresses({ list }) {
  const configured = (list ?? []).filter((a) => !a.auto)
  const auto = (list ?? []).filter((a) => a.auto)

  if (configured.length === 0) {
    if (auto.length === 0) return <div className="small faint">No IP</div>
    return (
      <div className="small faint" title={auto.map((a) => a.cidr ?? a.address).join('\n')}>
        <span className="mono">{auto[0].address}</span>
        <div>Link-local only, not configured</div>
      </div>
    )
  }

  const shown = configured.slice(0, 3)
  const rest = configured.slice(3)

  return (
    <div className="small mono faint">
      {shown.map((a) => (
        <div key={a.address}>{a.cidr ?? a.address}</div>
      ))}
      {rest.length ? (
        <div title={rest.map((a) => a.cidr ?? a.address).join('\n')}>+ {formatNumber(rest.length)} more</div>
      ) : null}
    </div>
  )
}

/** Current rate, with the counter since boot underneath it. */
function RateCell({ perSec, total }) {
  return (
    <td className="num">
      <span>{perSec != null ? `${formatBytes(perSec)}/s` : '–'}</span>
      <div className="small faint">{total != null ? formatBytes(total) : '–'}</div>
    </td>
  )
}
