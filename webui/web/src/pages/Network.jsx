import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { formatRichRule, parseSource } from '../../../shared/firewall.js'
import { del, get, post, qs } from '../api/client.js'
import { PageHead } from '../components/Layout.jsx'
import { ConfirmDialog, Modal } from '../components/Modal.jsx'
import { useToast } from '../components/Toast.jsx'
import { formatBytes, formatLinkSpeed, formatNumber, plural } from '../components/format.js'
import { linkState } from '../components/status.js'
import { FieldError, QueryState, Section, StateBadge } from '../components/ui.jsx'

/** Services on these ports have no authentication at all. */
const UNAUTHENTICATED = new Set(['rpc'])

/**
 * Ports better allowed for one source than for everyone: the one above, and
 * the Media API, whose key and logins cross the network as plain HTTP.
 */
const PREFER_SOURCE = new Set([...UNAUTHENTICATED, 'media'])

const KIND_LABEL = {
  thunderbolt: 'USB4/TB',
  ethernet: 'Ethernet',
  usb: 'USB',
  wifi: 'Wi-Fi',
  virtual: 'Virtual',
  other: 'Other',
}

/**
 * Everything about this box's networking that is worth touching from a browser:
 * which links exist and how they are addressed, and which ports the firewall
 * lets through.
 *
 * Deliberately not here: assigning addresses. Reconfiguring an interface from a
 * page that is served over that same interface is how a box ends up needing a
 * keyboard and a monitor, so the address for a new USB4 link is a command to
 * copy rather than a button to press.
 *
 * Port actions use one verb pair throughout: Allow / Block. Allowing for one
 * source creates a rule; taking that away is "Remove rule".
 */
export function Network() {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [pending, setPending] = useState(null)
  const [sourceFor, setSourceFor] = useState(null)

  const network = useQuery({
    queryKey: ['network'],
    queryFn: () => get('/network'),
    refetchInterval: 10_000,
  })

  const allowPort = useMutation({
    mutationFn: ({ port, protocol }) => post('/network/firewall/ports', { port, protocol }),
    onSuccess: (result) => {
      if (result.permanent) {
        toast.success(`Port ${result.spec} allowed in zone ${result.zone}.`)
      } else {
        toast.info(`Port ${result.spec} allowed until the next reboot only — the permanent rule failed.`)
      }
      setPending(null)
      queryClient.invalidateQueries({ queryKey: ['network'] })
    },
    onError: (err) => toast.error(err),
  })

  const blockPort = useMutation({
    mutationFn: ({ port, protocol }) => del(`/network/firewall/ports${qs({ port, protocol })}`),
    onSuccess: (result) => {
      toast.success(`Port ${result.spec} blocked.`)
      setPending(null)
      queryClient.invalidateQueries({ queryKey: ['network'] })
    },
    onError: (err) => toast.error(err),
  })

  const addRule = useMutation({
    mutationFn: ({ port, protocol, source }) => post('/network/firewall/rules', { port, protocol, source }),
    onSuccess: (result, { port, source }) => {
      if (result.permanent) {
        toast.success(`Port ${port} allowed for ${source}.`)
      } else {
        toast.info(
          `Port ${port} allowed for ${source} until the next reboot only — the permanent rule failed.`,
        )
      }
      setSourceFor(null)
      queryClient.invalidateQueries({ queryKey: ['network'] })
    },
    onError: (err) => toast.error(err),
  })

  const removeRule = useMutation({
    mutationFn: ({ raw }) => del(`/network/firewall/rules${qs({ rule: raw })}`),
    onSuccess: (_result, { source }) => {
      toast.success(`Rule for ${source} removed.`)
      setPending(null)
      queryClient.invalidateQueries({ queryKey: ['network'] })
    },
    onError: (err) => toast.error(err),
  })

  const busy = allowPort.isPending || blockPort.isPending || addRule.isPending || removeRule.isPending

  return (
    <>
      <PageHead title="Network" description="This box's interfaces and the ports the firewall lets through.">
        <button
          className="btn"
          type="button"
          onClick={() => queryClient.invalidateQueries({ queryKey: ['network'] })}
          disabled={network.isFetching}
        >
          {network.isFetching ? 'Refreshing…' : 'Refresh'}
        </button>
      </PageHead>

      <QueryState query={network}>
        {(data) => (
          <>
            <Interfaces list={data.interfaces} />
            <Firewall
              firewall={data.firewall}
              ports={data.ports}
              others={data.others}
              otherRules={data.otherRules}
              busy={busy}
              onAllow={(port) => setPending({ ...port, action: 'allow' })}
              onBlock={(port) => setPending({ ...port, action: 'block' })}
              onAllowSource={(port) => setSourceFor(port)}
              onRemoveRule={(port, rule) => setPending({ ...port, action: 'remove-rule', rule })}
            />
          </>
        )}
      </QueryState>

      {sourceFor ? (
        <SourceDialog
          port={sourceFor}
          busy={busy}
          onSubmit={(source) =>
            addRule.mutate({
              port: sourceFor.port,
              protocol: sourceFor.protocol,
              source,
            })
          }
          onClose={() => setSourceFor(null)}
        />
      ) : null}

      {pending ? (
        <PortConfirm
          pending={pending}
          busy={busy}
          onConfirm={() => {
            if (pending.action === 'allow') {
              allowPort.mutate({
                port: pending.port,
                protocol: pending.protocol,
              })
            } else if (pending.action === 'remove-rule') {
              removeRule.mutate(pending.rule)
            } else {
              blockPort.mutate({
                port: pending.port,
                protocol: pending.protocol,
              })
            }
          }}
          onClose={() => setPending(null)}
        />
      ) : null}
    </>
  )
}

const CONFIRM = {
  allow: { title: 'Allow port', confirm: 'Allow', busy: 'Allowing…' },
  block: { title: 'Block port', confirm: 'Block', busy: 'Blocking…' },
  'remove-rule': {
    title: 'Remove rule',
    confirm: 'Remove',
    busy: 'Removing…',
  },
}

function PortConfirm({ pending, busy, onConfirm, onClose }) {
  const words = CONFIRM[pending.action]
  return (
    <ConfirmDialog
      title={words.title}
      danger={pending.action !== 'allow' || UNAUTHENTICATED.has(pending.kind)}
      confirmLabel={words.confirm}
      busyLabel={words.busy}
      busy={busy}
      message={
        <div className="stack-sm">
          <p>
            <strong>
              Port {pending.port}/{pending.protocol}
            </strong>{' '}
            — {pending.purpose}.
          </p>
          {pending.action === 'allow' ? (
            <>
              <p className="small muted">{pending.detail}</p>
              {PREFER_SOURCE.has(pending.kind) ? (
                <p className="small">
                  For this port, allowing <strong>only one source</strong> is the better choice — use “Allow
                  for source” for that.
                </p>
              ) : null}
              <p className="small faint">
                The rule applies at once and survives a reboot. No <code>firewall-cmd --reload</code> is run;
                it would drop the forwarding rules of running containers.
              </p>
            </>
          ) : pending.action === 'remove-rule' ? (
            <p className="small muted">
              The rule for <span className="mono">{pending.rule?.source}</span> goes away. Nothing there can
              reach this port any more.
            </p>
          ) : (
            <p className="small muted">
              The service is then reachable from this box only. Open connections stay up; new ones no longer
              get through.
            </p>
          )}
        </div>
      }
      onConfirm={onConfirm}
      onClose={onClose}
    />
  )
}

/**
 * Ask for the network that may reach a port.
 *
 * The rule that will be created is shown while it is typed, because it is the
 * same string firewalld would print back — somebody who knows the syntax can
 * see at a glance that this is doing what they would have done by hand.
 */
function SourceDialog({ port, busy, onSubmit, onClose }) {
  const [source, setSource] = useState('')
  const parsed = parseSource(source)
  const preview = formatRichRule({
    port: port.port,
    protocol: port.protocol,
    source,
  })

  return (
    <Modal
      title={`Allow port ${port.port} for source`}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!parsed || busy}
            onClick={() => onSubmit(parsed.cidr)}
          >
            {busy ? 'Allowing…' : 'Allow'}
          </button>
        </>
      }
    >
      <div className="stack">
        <p className="small muted">
          {port.purpose}. Only the given address or network can reach the port; it stays blocked for
          everything else.
        </p>
        <div className="field">
          <label htmlFor="firewall-source">Source (IPv4 address or network)</label>
          <input
            id="firewall-source"
            type="text"
            placeholder="10.7.7.0/24"
            value={source}
            autoFocus
            onChange={(e) => setSource(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && parsed && !busy) onSubmit(parsed.cidr)
            }}
          />
          <FieldError>
            {source && !parsed ? (
              <>
                Not an IPv4 address or a network in CIDR notation. Examples:{' '}
                <span className="mono">10.7.7.12</span> for a single machine,{' '}
                <span className="mono">10.7.7.0/24</span> for a whole subnet. IPv6 is not supported here.
              </>
            ) : null}
          </FieldError>
        </div>
        {preview ? (
          <div className="stack-sm">
            <span className="small faint">This creates the rule:</span>
            <pre className="snippet snippet-wrap">{preview}</pre>
          </div>
        ) : null}
      </div>
    </Modal>
  )
}

function Interfaces({ list }) {
  if (!list) {
    return (
      <Section title="Interfaces">
        <p className="muted small">
          This machine has no <code>/proc/net/dev</code> — normal on a development machine.
        </p>
      </Section>
    )
  }

  return (
    <Section title="Interfaces" description={`${plural(list.length, 'interface')} found`}>
      {list.length === 0 ? (
        <div className="empty">No network interfaces found.</div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Addresses</th>
                <th>Link</th>
                <th>MAC · MTU</th>
                <th className="num">Transferred</th>
              </tr>
            </thead>
            <tbody>
              {list.map((iface) => (
                <InterfaceRow key={iface.name} iface={iface} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  )
}

function InterfaceRow({ iface }) {
  const speed = iface.operstate === 'up' ? formatLinkSpeed(iface.speedMbit) : null
  return (
    <tr>
      <td>
        <strong className="mono">{iface.name}</strong>
        <div className="small faint">{KIND_LABEL[iface.kind] ?? iface.kind}</div>
      </td>
      <td className="small mono">
        {iface.addresses?.length ? (
          iface.addresses.map((a) => (
            <div key={a.address} className={a.auto ? 'faint' : ''}>
              {a.cidr ?? a.address}
              {a.auto ? <span className="small"> (automatic)</span> : null}
            </div>
          ))
        ) : (
          <span className="faint">None</span>
        )}
      </td>
      <td className="small">
        <StateBadge state={linkState(iface.operstate ?? 'unknown')} />
        {speed ? (
          <div className="faint">
            {speed}
            {iface.lanes ? ` · ${plural(iface.lanes, 'lane')}` : ''}
          </div>
        ) : null}
        {iface.errors > 0 || iface.dropped > 0 ? (
          <div className="small text-warn">
            {plural(iface.errors, 'error')} · {formatNumber(iface.dropped)} dropped
          </div>
        ) : null}
      </td>
      <td className="small mono faint">
        {iface.mac ?? '–'}
        <div>{iface.mtu ? `MTU ${iface.mtu}` : ''}</div>
      </td>
      <td className="num faint">
        ↓ {formatBytes(iface.rxBytes)}
        <div>↑ {formatBytes(iface.txBytes)}</div>
      </td>
    </tr>
  )
}

function Firewall({
  firewall,
  ports,
  others,
  otherRules,
  busy,
  onAllow,
  onBlock,
  onAllowSource,
  onRemoveRule,
}) {
  if (!firewall) return null
  const manageable = firewall.permitted && firewall.running

  return (
    <Section
      title="Firewall"
      description={
        firewall.available && firewall.running ? `firewalld · zone ${firewall.zone ?? '–'}` : 'firewalld'
      }
    >
      {firewall.reason ? (
        <div className={`alert small ${firewall.permitted ? 'alert-info' : 'alert-warn'}`}>
          {firewall.reason}
        </div>
      ) : null}

      {ports?.length ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Port</th>
                <th>Purpose</th>
                <th>Status</th>
                <th className="actions" aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {ports.map((port) => (
                <tr key={`${port.port}/${port.protocol}`}>
                  <td className="mono">
                    <strong>{port.port}</strong>
                    <span className="faint small">/{port.protocol}</span>
                  </td>
                  <td className="small">
                    {port.purpose}
                    {port.running === false ? <div className="small faint">Server not running.</div> : null}
                    {port.loopbackOnly ? (
                      <div className="small faint">
                        Bound to 127.0.0.1 only — allowing it takes effect once the server is recreated with
                        network access.
                      </div>
                    ) : null}
                  </td>
                  <td>
                    {/* Without a running firewall nothing is blocked, and
                        "Blocked" would be a lie in the reassuring direction. */}
                    {!manageable ? (
                      <span className="faint small">–</span>
                    ) : port.open ? (
                      <span className="badge badge-ok">Allowed</span>
                    ) : port.sources?.length ? (
                      <span className="badge badge-info">Source only</span>
                    ) : (
                      <span className="badge">Blocked</span>
                    )}
                    {port.sources?.map((source) => (
                      <div key={source.raw} className="row small mt-1">
                        <span className="mono faint">{source.source}</span>
                        {manageable ? (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            disabled={busy}
                            aria-label={`Remove rule for ${source.source}`}
                            title={`Remove rule for ${source.source}`}
                            onClick={() => onRemoveRule(port, source)}
                          >
                            ✕
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </td>
                  <td className="actions">
                    <div className="row-end">
                      {manageable ? (
                        <>
                          {!port.open ? (
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={busy}
                              onClick={() => onAllow(port)}
                            >
                              Allow
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busy}
                            onClick={() => onAllowSource(port)}
                          >
                            Allow for source
                          </button>
                          {port.open ? (
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={busy}
                              onClick={() => onBlock(port)}
                            >
                              Block
                            </button>
                          ) : null}
                        </>
                      ) : firewall.available && firewall.running ? (
                        <code className="small">
                          firewall-cmd --add-port={port.port}/{port.protocol}
                        </code>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="empty">No ports to manage.</div>
      )}

      {others?.length || otherRules?.length ? (
        <div className="small faint">
          Also in this zone, but not managed by this app — such rules come from elsewhere, SSH for example,
          and are deliberately left alone:
          {others?.length ? <div className="mono mt-1">{others.join(', ')}</div> : null}
          {otherRules?.map((rule) => (
            <div key={rule} className="mono truncate mt-1" title={rule}>
              {rule}
            </div>
          ))}
        </div>
      ) : null}

      {!firewall.permitted && firewall.available ? (
        <p className="small faint">
          Installed as root, the app could allow these ports here with a click. By hand, each port needs one{' '}
          <code>--add-port</code> for now and one with <code>--permanent</code> for the next boot — a{' '}
          <code>--reload</code> is not needed and would disturb the forwarding of running containers.
        </p>
      ) : null}
    </Section>
  )
}
