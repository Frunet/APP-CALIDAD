import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useAuth } from '../../auth/AuthContext'
import { isNetworkError } from '../../lib/network'
import { RESULT_LABELS, type Result } from '../../lib/evaluation'
import { evaluateDraft } from './evaluate'
import { PhotoPicker } from '../../components/PhotoPicker'
import { palletResult, summarize, toNumber, type WeightConfig } from '../../lib/calculations'
import { byCaliberName, useMasters } from '../../lib/masters'
import { GENERAL_PHOTO_LABELS, type PhotoDraft, type ReceptionDraft } from '../../types'
import {
  deleteReception,
  emptyDraft,
  findAgreement,
  listAgreements,
  loadReception,
  newId,
  saveReception,
  type AgreementWithSupplier,
} from './api'
import { MAX_PALLETS, mergeImportedPallets, readPalletWorkbook } from './palletImport'
import { useSync } from './SyncContext'
import { ThermoSection } from './ThermoSection'

const LEGACY_ORIGIN = '__legacy'
const STEPS = ['Recepción', 'Palets', 'Calidad', 'Fotos', 'Resultado'] as const

export function ReceptionEditor() {
  const { id } = useParams()
  const navigate = useNavigate()
  const { canReview, profile } = useAuth()
  const { enqueue } = useSync()
  const [draft, setDraft] = useState<ReceptionDraft | null>(id ? null : emptyDraft())
  const [palletCountText, setPalletCountText] = useState('1')
  const currentDraft = useRef(draft)
  currentDraft.current = draft
  const palletFile = useRef<HTMLInputElement>(null)
  const [importing, setImporting] = useState(false)
  const [importMessage, setImportMessage] = useState<{ text: string; error: boolean } | null>(null)
  const [step, setStep] = useState(0)
  const [agreements, setAgreements] = useState<AgreementWithSupplier[]>([])
  const [loadedAgreement, setLoadedAgreement] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [processing, setProcessing] = useState(0)
  // decisión tal como estaba al cargar: sirve para saber si Calidad la ha cambiado
  const origDecision = useRef<{ decision: Result | null; note: string }>({ decision: null, note: '' })
  const [error, setError] = useState<string | null>(null)
  const { products, calibers, suppliers, defectTypes, origins, loaded: mastersLoaded, error: mastersError } = useMasters()

  useEffect(() => {
    listAgreements().then(setAgreements).catch(() => setAgreements([]))
  }, [])

  useEffect(() => {
    if (!id) return
    loadReception(id)
      .then((d) => {
        origDecision.current = { decision: d.decision, note: d.decision_note }
        setDraft(d)
      })
      .catch(() => setError('No se pudo cargar la recepción.'))
  }, [id])

  // Se mantiene separado para que en el móvil se pueda borrar el campo y escribir otra cantidad.
  useEffect(() => {
    if (draft) setPalletCountText(String(draft.pallets.length))
  }, [draft?.id, draft?.pallets.length])

  // En una recepción nueva se preselecciona el primer producto activo.
  useEffect(() => {
    if (!mastersLoaded) return
    setDraft((d) => {
      if (!d || d.product_id) return d
      const first = products.find((p) => p.active)
      return first ? { ...d, product_id: first.id, product: first.name } : d
    })
  }, [mastersLoaded, products])

  const cfg: WeightConfig = useMemo(
    () => ({
      minKgBox: toNumber(draft?.min_kg_box) ?? 0,
      tareBox: toNumber(draft?.tare_box) ?? 0,
      tarePallet: toNumber(draft?.tare_pallet) ?? 0,
      tareOther: toNumber(draft?.tare_other) ?? 0,
    }),
    [draft?.min_kg_box, draft?.tare_box, draft?.tare_pallet, draft?.tare_other],
  )

  if (!draft) return <div className="card muted">{error ?? 'Cargando…'}</div>

  const set = <K extends keyof ReceptionDraft>(key: K, value: ReceptionDraft[K]) =>
    setDraft((d) => (d ? { ...d, [key]: value } : d))

  /** Al cambiar proveedor/producto/formato se buscan las condiciones pactadas. */
  function applyAgreement(next: ReceptionDraft) {
    const a = findAgreement(agreements, next.supplier_id, next.product_id, next.format)
    if (!a) {
      setLoadedAgreement(null)
      // sin especificación: no hay límites de calidad que vigilar
      setDraft({ ...next, limit_max_temperature: '', limit_min_brix: '', limit_max_defect_pct: '', limit_min_dry_matter: '', limit_max_transport_temp: '' })
      return
    }
    setLoadedAgreement(`${a.suppliers?.name} · ${a.products?.name}${a.format ? ' · ' + a.format : ''}`)
    setDraft({
      ...next,
      boxes_per_pallet: String(a.boxes_per_pallet),
      min_kg_box: String(a.min_kg_box),
      tare_box: String(a.tare_box),
      tare_pallet: String(a.tare_pallet),
      tare_other: String(a.tare_other),
      limit_max_temperature: a.max_temperature === null ? '' : String(a.max_temperature),
      limit_min_brix: a.min_brix === null ? '' : String(a.min_brix),
      limit_max_defect_pct: a.max_defect_pct === null ? '' : String(a.max_defect_pct),
      limit_min_dry_matter: a.min_dry_matter === null ? '' : String(a.min_dry_matter),
      limit_max_transport_temp: a.max_transport_temp === null ? '' : String(a.max_transport_temp),
      pallets: next.pallets.map((p) => ({ ...p, boxes: String(a.boxes_per_pallet) })),
    })
  }

  function setProduct(productId: string) {
    const prod = products.find((p) => p.id === productId)
    applyAgreement({ ...draft!, product_id: productId || null, product: prod?.name ?? '', caliber_id: null, caliber: '' })
  }

  function setSupplier(supplierId: string) {
    const sup = suppliers.find((x) => x.id === supplierId)
    applyAgreement({ ...draft!, supplier_id: supplierId || null, supplier_name: sup?.name ?? '' })
  }

  function setCaliber(caliberId: string) {
    const cal = calibers.find((c) => c.id === caliberId)
    setDraft({ ...draft!, caliber_id: caliberId || null, caliber: cal?.name ?? '' })
  }

  const currentProduct = products.find((p) => p.id === draft.product_id)
  const productOptions = products.filter((p) => p.active || p.id === draft.product_id)
  const supplierOptions = suppliers.filter((x) => x.active || x.id === draft.supplier_id)
  const caliberOptions = calibers
    .filter((c) => c.product_id === draft.product_id && (c.active || c.id === draft.caliber_id))
    .sort(byCaliberName)

  function setPalletCount(n: number) {
    const count = Math.max(1, Math.min(MAX_PALLETS, n || 1))
    const pallets = draft!.pallets.slice(0, count)
    while (pallets.length < count) pallets.push({ boxes: draft!.boxes_per_pallet, gross: '' })
    // las fotos de origen de palets que desaparecen se descartan
    setDraft({ ...draft!, pallets, photos: draft!.photos.filter((p) => p.kind !== 'origin' || (p.palletIndex ?? 0) < count) })
  }

  async function importPallets(file: File) {
    setImporting(true)
    setImportMessage(null)
    try {
      const imported = await readPalletWorkbook(await file.arrayBuffer())
      const latest = currentDraft.current
      if (!latest || latest.id !== draft?.id) return
      const pallets = mergeImportedPallets(latest, imported)
      set('pallets', pallets)
      setPalletCountText(String(pallets.length))
      setImportMessage({
        text: `Palets importados: ${imported.length}. Guarda la recepción para incluirlos en el control.`,
        error: false,
      })
    } catch (e) {
      setImportMessage({ text: e instanceof Error ? e.message : 'No se pudo importar el Excel.', error: true })
    } finally {
      setImporting(false)
    }
  }

  const results = draft.pallets.map((p) => palletResult(p.boxes, p.gross, cfg))
  const summary = summarize(results)
  const evaluation = evaluateDraft(draft, !!currentProduct?.has_dry_matter)
  const breachNote = (...keys: string[]) =>
    evaluation.checks
      .filter((c) => keys.includes(c.key) && c.status === 'breach')
      .map((c) => (
        <div className="result bad" key={c.key}>
          ⚠ {c.detail}
        </div>
      ))

  const addPhotos = (added: PhotoDraft[]) => setDraft((d) => (d ? { ...d, photos: [...d.photos, ...added] } : d))
  const trackBusy = (b: boolean) => setProcessing((n) => n + (b ? 1 : -1))
  const removePhoto = (pid: string) => set('photos', draft.photos.filter((p) => p.id !== pid))

  async function save(status: 'draft' | 'closed', thenReport = false) {
    if (!draft!.supplier_id) {
      setError('Selecciona el proveedor.')
      setStep(0)
      return
    }
    if (!draft!.product_id) {
      setError('Selecciona el producto.')
      setStep(0)
      return
    }
    setSaving(true)
    setError(null)
    try {
      // Guardar sin cerrar nunca reabre una recepción ya cerrada.
      const finalStatus = draft!.status === 'closed' ? 'closed' : status
      // La materia seca solo aplica a los productos que la piden.
      const lab = currentProduct?.has_dry_matter ? {} : { dry_matter: '', lab_ref: '' }
      const evaluated = evaluateDraft({ ...draft!, ...lab }, !!currentProduct?.has_dry_matter)
      const decisionChanged = draft!.decision !== origDecision.current.decision || draft!.decision_note !== origDecision.current.note
      const toSave = {
        ...draft!,
        ...lab,
        status: finalStatus,
        id: draft!.id ?? newId(),
        breaches: evaluated.breaches,
        auto_result: evaluated.suggestion,
        // quién y cuándo decidió el resultado (solo si lo cambia Calidad o el administrador)
        ...(canReview && decisionChanged
          ? draft!.decision || draft!.decision_note
            ? { decided_by: profile?.id ?? null, decided_at: new Date().toISOString() }
            : { decided_by: null, decided_at: null }
          : {}),
      }

      // Sin conexión: se guarda en el dispositivo y se envía solo al volver la red.
      if (!navigator.onLine) {
        await enqueue(toSave)
        navigate('/saved', { replace: true, state: { queued: true } })
        return
      }
      try {
        const savedId = await saveReception(toSave)
        if (!canReview) navigate('/saved', { replace: true })
        else navigate(thenReport ? `/receptions/${savedId}/report` : '/', { replace: true })
      } catch (e) {
        if (!isNetworkError(e)) throw e
        // Se perdió la conexión a mitad de guardado: se reintenta desde el principio (es idempotente).
        await enqueue(toSave)
        navigate('/saved', { replace: true, state: { queued: true } })
      }
    } catch (e) {
      setError(`No se pudo guardar: ${(e as { message?: string }).message ?? 'error desconocido'}`)
      setSaving(false)
    }
  }

  async function remove() {
    if (!draft!.id || !confirm('¿Eliminar esta recepción y todas sus fotos? No se puede deshacer.')) return
    try {
      await deleteReception(draft!.id)
      navigate('/', { replace: true })
    } catch {
      setError('No se pudo eliminar.')
    }
  }

  return (
    <div>
      <div className="steps no-print">
        {STEPS.map((label, i) => (
          <button key={label} className={i === step ? 'active' : ''} onClick={() => setStep(i)}>
            {i + 1}. {label}
          </button>
        ))}
      </div>

      {error && <div className="result bad">{error}</div>}

      {step === 0 && (
        <div className="card">
          <h2>Datos de recepción</h2>
          {mastersError && <div className="result bad">{mastersError}</div>}
          {mastersLoaded && !suppliers.length && (
            <div className="result">No hay proveedores dados de alta. Un administrador debe crearlos en Maestros.</div>
          )}
          <div className={'banner' + (loadedAgreement ? ' ok' : '')}>
            {loadedAgreement ? `✓ Condiciones cargadas: ${loadedAgreement}` : 'Sin condiciones de proveedor cargadas'}
          </div>
          <div className="grid">
            <label>
              Producto
              <select value={draft.product_id ?? ''} onChange={(e) => setProduct(e.target.value)}>
                <option value="">— Selecciona —</option>
                {productOptions.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Proveedor
              <select value={draft.supplier_id ?? ''} onChange={(e) => setSupplier(e.target.value)}>
                <option value="">— Selecciona —</option>
                {supplierOptions.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Calibre
              <select value={draft.caliber_id ?? ''} onChange={(e) => setCaliber(e.target.value)} disabled={!caliberOptions.length}>
                <option value="">{caliberOptions.length ? '— Sin calibre —' : 'Sin calibres definidos'}</option>
                {caliberOptions.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Formato / referencia
              <input value={draft.format} onChange={(e) => applyAgreement({ ...draft, format: e.target.value })} placeholder="Ej. Caja 12 kg" />
            </label>
            <label>
              Lote
              <input value={draft.lot} onChange={(e) => set('lot', e.target.value)} placeholder="Lote" />
            </label>
            <label>
              Origen
              <select
                value={draft.origin_id ?? (draft.origin ? LEGACY_ORIGIN : '')}
                onChange={(e) => {
                  const o = origins.find((x) => x.id === e.target.value)
                  // «anterior» = texto libre de recepciones antiguas: se conserva mientras no se elija otro origen
                  if (e.target.value === LEGACY_ORIGIN) return
                  setDraft({ ...draft, origin_id: o?.id ?? null, origin: o?.name ?? '' })
                }}
              >
                <option value="">— Selecciona —</option>
                {!draft.origin_id && draft.origin && <option value={LEGACY_ORIGIN}>{draft.origin} (anterior)</option>}
                {origins
                  .filter((o) => o.active || o.id === draft.origin_id)
                  .map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Matrícula / camión
              <input value={draft.truck} onChange={(e) => set('truck', e.target.value)} placeholder="Matrícula" />
            </label>
            <label>
              Fecha y hora
              <input type="datetime-local" value={draft.received_at} onChange={(e) => set('received_at', e.target.value)} />
            </label>
            <label>
              Nº de palets
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                value={palletCountText}
                onChange={(e) => {
                  setPalletCountText(e.target.value)
                }}
                onBlur={() => {
                  if (!palletCountText || !/^\d+$/.test(palletCountText)) {
                    setPalletCountText(String(draft.pallets.length))
                  } else {
                    setPalletCount(Number(palletCountText))
                  }
                }}
              />
            </label>
            <label>
              Cajas por palet
              <input
                type="number"
                min={1}
                value={draft.boxes_per_pallet}
                onChange={(e) => {
                  set('boxes_per_pallet', e.target.value)
                  set('pallets', draft.pallets.map((p) => ({ ...p, boxes: e.target.value })))
                }}
              />
            </label>
            <label>
              Mínimo kg/caja
              <input type="number" step="0.1" value={draft.min_kg_box} onChange={(e) => set('min_kg_box', e.target.value)} />
            </label>
            <label>
              Tara caja (kg/unidad)
              <input type="number" step="0.01" value={draft.tare_box} onChange={(e) => set('tare_box', e.target.value)} />
            </label>
            <label>
              Tara palet (kg)
              <input type="number" step="0.1" value={draft.tare_pallet} onChange={(e) => set('tare_pallet', e.target.value)} />
            </label>
            <label>
              Tara otros (kg)
              <input type="number" step="0.1" value={draft.tare_other} onChange={(e) => set('tare_other', e.target.value)} />
            </label>
          </div>
          <p className="muted">
            El mínimo neto de cada palet es: nº de cajas × kg mínimo/caja. Ejemplo: 80 cajas × 12 kg = 960 kg netos.
          </p>
        </div>
      )}

      {step === 1 && (
        <div className="card">
          <h2>Pesaje individual de palets</h2>
          <p className="muted">Tara total = (cajas × tara/caja) + tara palet + otras taras. Neto = bruto − tara.</p>
          <div className="actions">
            <input
              ref={palletFile}
              type="file"
              accept=".xlsx"
              hidden
              onChange={(e) => {
                const file = e.currentTarget.files?.[0]
                e.currentTarget.value = ''
                if (file) void importPallets(file)
              }}
            />
            <button className="btn secondary" disabled={saving || importing || processing > 0} onClick={() => palletFile.current?.click()}>
              {importing ? 'Importando…' : 'Importar Excel'}
            </button>
          </div>
          <p className="muted">Archivo .xlsx con «N.º de palet» y «Peso bruto (kg)». Las fotos son opcionales.</p>
          {importMessage && (
            <div className={`result ${importMessage.error ? 'bad' : 'ok'}`} role={importMessage.error ? 'alert' : 'status'}>
              {importMessage.text}
            </div>
          )}
          {draft.pallets.map((p, i) => {
            const r = results[i]
            return (
              <div className="pallet" key={i}>
                <div className="pallet-head">
                  <span>Palet {p.number ?? i + 1}</span>
                  <span className="badge">{!r.valid ? 'Pendiente' : r.ok ? 'OK' : 'BAJO MÍNIMO'}</span>
                </div>
                <div className="pgrid">
                  <label>
                    Nº cajas
                    <input
                      type="number"
                      min={1}
                      value={p.boxes}
                      onChange={(e) => set('pallets', draft.pallets.map((x, j) => (j === i ? { ...x, boxes: e.target.value } : x)))}
                    />
                  </label>
                  <label>
                    Peso bruto (kg)
                    <input
                      type="number"
                      step="0.1"
                      inputMode="decimal"
                      value={p.gross}
                      placeholder="Ej. 1015"
                      onChange={(e) => set('pallets', draft.pallets.map((x, j) => (j === i ? { ...x, gross: e.target.value } : x)))}
                    />
                  </label>
                  <label>
                    Tara total (kg)
                    <input readOnly value={r.tare.toFixed(2)} />
                  </label>
                </div>
                <div className={'result' + (r.valid ? (r.ok ? ' ok' : ' bad') : '')}>
                  {r.valid
                    ? `Neto: ${r.net!.toFixed(1)} kg · Mínimo: ${r.minimum.toFixed(1)} kg · ${r.net! - r.minimum >= 0 ? '+' : ''}${(r.net! - r.minimum).toFixed(1)} kg`
                    : `Mínimo neto: ${r.minimum.toFixed(1)} kg`}
                </div>
                <label style={{ marginTop: 10 }}>Foto del palet de origen (palet {p.number ?? i + 1})</label>
                <PhotoPicker kind="origin" palletIndex={i} photos={draft.photos} onAdd={addPhotos} onRemove={removePhoto} onBusy={trackBusy} />
              </div>
            )
          })}
          <div className={'result ' + (summary.belowMin ? 'bad' : 'ok')}>
            Palets pesados: {summary.weighed}/{summary.total} · Por debajo del mínimo: {summary.belowMin} · Neto total:{' '}
            {summary.netTotal.toFixed(1)} kg
          </div>
        </div>
      )}

      {step === 2 && (
        <div className="card">
          <h2>Control de calidad</h2>
          <div className="grid">
            <label>
              Temperatura (°C)
              <input type="number" step="0.1" value={draft.temperature} onChange={(e) => set('temperature', e.target.value)} />
            </label>
            <label>
              Firmeza
              <input value={draft.firmness} onChange={(e) => set('firmness', e.target.value)} placeholder="Firme / media / blanda" />
            </label>
            <label>
              °Brix
              <input type="number" step="0.1" value={draft.brix} onChange={(e) => set('brix', e.target.value)} />
            </label>
          </div>
          {breachNote('temperature', 'brix')}

          <h3>Defectos detectados</h3>
          {draft.defects.map((d, i) => (
            <div className="pallet" key={d.id}>
              <div className="pallet-head">
                <span>Defecto {i + 1}</span>
                <button
                  type="button"
                  className="btn secondary"
                  onClick={() => {
                    const rest = draft.defects.filter((x) => x.id !== d.id)
                    setDraft({
                      ...draft,
                      defects: rest.length ? rest : [{ id: newId(), defectTypeId: null, name: '', percent: '' }],
                      photos: draft.photos.filter((p) => p.defectId !== d.id),
                    })
                  }}
                >
                  Eliminar
                </button>
              </div>
              <div className="grid">
                <label>
                  Tipo de defecto
                  <select
                    value={d.defectTypeId ?? ''}
                    onChange={(e) => {
                      const t = defectTypes.find((x) => x.id === e.target.value)
                      set('defects', draft.defects.map((x) => (x.id === d.id ? { ...x, defectTypeId: t?.id ?? null, name: t?.name ?? '' } : x)))
                    }}
                  >
                    <option value="">Selecciona un defecto</option>
                    {defectTypes
                      .filter((t) => t.active || t.id === d.defectTypeId)
                      .map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                  </select>
                </label>
                <label>
                  Porcentaje (%)
                  <input
                    type="number"
                    step="0.1"
                    min={0}
                    max={100}
                    value={d.percent}
                    placeholder="Ej. 4.5"
                    onChange={(e) => set('defects', draft.defects.map((x) => (x.id === d.id ? { ...x, percent: e.target.value } : x)))}
                  />
                </label>
              </div>
              <label style={{ marginTop: 10 }}>Fotografías del defecto</label>
              <PhotoPicker kind="defect" defectId={d.id} photos={draft.photos} onAdd={addPhotos} onRemove={removePhoto} onBusy={trackBusy} />
            </div>
          ))}
          <div className="actions">
            <button type="button" className="btn secondary" onClick={() => set('defects', [...draft.defects, { id: newId(), defectTypeId: null, name: '', percent: '' }])}>
              + Añadir defecto
            </button>
          </div>
          {breachNote('defects')}

          {currentProduct?.has_dry_matter && (
            <>
              <h3>Materia seca · laboratorio</h3>
              <div className="grid">
                <label>
                  Referencia laboratorio
                  <input value={draft.lab_ref} onChange={(e) => set('lab_ref', e.target.value)} placeholder="LAB-2026-001" />
                </label>
                <label>
                  Resultado (%)
                  <input type="number" step="0.1" value={draft.dry_matter} onChange={(e) => set('dry_matter', e.target.value)} />
                </label>
              </div>
              <p className="muted">Puede quedar pendiente y completarse después.</p>
              {breachNote('dryMatter')}
            </>
          )}
          <ThermoSection
            thermos={draft.thermos}
            photos={draft.photos}
            limit={draft.limit_max_transport_temp}
            onChange={(t) => set('thermos', t)}
            onAddPhotos={addPhotos}
            onRemovePhoto={removePhoto}
            onBusy={trackBusy}
          />
          {breachNote('transport')}
          <label style={{ marginTop: 12 }}>
            Observaciones
            <textarea value={draft.notes} onChange={(e) => set('notes', e.target.value)} placeholder="Incidencias, aspecto, daños, maduración..." />
          </label>
        </div>
      )}

      {step === 3 && (
        <div className="card">
          <h2>Fotografías generales</h2>
          <p className="muted">Las fotos de defectos se hacen en Calidad, asociadas a cada defecto.</p>
          <div className="photo-grid">
            {(Object.keys(GENERAL_PHOTO_LABELS) as (keyof typeof GENERAL_PHOTO_LABELS)[]).map((k) => (
              <div className="photo-box" key={k}>
                <b>{GENERAL_PHOTO_LABELS[k]}</b>
                <PhotoPicker kind={k} photos={draft.photos} onAdd={addPhotos} onRemove={removePhoto} onBusy={trackBusy} />
              </div>
            ))}
          </div>
        </div>
      )}

      {step === 4 && (
        <div className="card">
          <h2>Resultado de la recepción</h2>
          <div className={'result-box res-' + evaluation.suggestion}>
            <div className="muted">Propuesta según las reglas</div>
            <strong>{RESULT_LABELS[evaluation.suggestion]}</strong>
            <span>
              {evaluation.breaches === 0 ? 'Sin incumplimientos' : `${evaluation.breaches} incumplimiento${evaluation.breaches === 1 ? '' : 's'}`}
            </span>
          </div>
          <div className="checks">
            {evaluation.checks.map((c) => (
              <div className={'check-row ' + c.status} key={c.key}>
                <span className="check-icon">{c.status === 'ok' ? '✓' : c.status === 'breach' ? '⚠' : '–'}</span>
                <b>{c.label}</b>
                <span>{c.detail}</span>
              </div>
            ))}
          </div>
          {evaluation.checks.length === 1 && (
            <p className="muted">
              Esta especificación no define límites de calidad (temperatura, °Brix, defectos…); solo se vigila el peso. Se pueden añadir en
              Especificaciones.
            </p>
          )}

          {canReview ? (
            <>
              <h3>Decisión de Calidad</h3>
              <label>
                Resultado final
                <select
                  value={draft.decision ?? ''}
                  onChange={(e) => set('decision', (e.target.value || null) as Result | null)}
                >
                  <option value="">Sin decisión (vale la propuesta)</option>
                  {(Object.keys(RESULT_LABELS) as Result[]).map((r) => (
                    <option key={r} value={r}>
                      {RESULT_LABELS[r]}
                    </option>
                  ))}
                </select>
              </label>
              <label style={{ marginTop: 10 }}>
                Comentario
                <textarea
                  value={draft.decision_note}
                  onChange={(e) => set('decision_note', e.target.value)}
                  placeholder="Motivo de la decisión, acuerdo con el proveedor, acciones…"
                />
              </label>
              {draft.decided_at && (
                <p className="muted">Decidido el {new Date(draft.decided_at).toLocaleString('es-ES', { dateStyle: 'short', timeStyle: 'short' })}.</p>
              )}
            </>
          ) : (
            draft.decision && (
              <div className={'result-box res-' + draft.decision}>
                <div className="muted">Decisión de Calidad</div>
                <strong>{RESULT_LABELS[draft.decision]}</strong>
                {draft.decision_note && <span>{draft.decision_note}</span>}
              </div>
            )
          )}
        </div>
      )}

      <div className="actions no-print sticky-actions">
        {step > 0 && (
          <button className="btn secondary" onClick={() => setStep(step - 1)}>
            ← Atrás
          </button>
        )}
        {step < STEPS.length - 1 && (
          <button className="btn" onClick={() => setStep(step + 1)}>
            Siguiente →
          </button>
        )}
        <button className="btn secondary" disabled={saving || importing || processing > 0} onClick={() => save('draft')}>
          {saving ? 'Guardando…' : processing > 0 ? 'Procesando fotos…' : 'Guardar borrador'}
        </button>
        {step === STEPS.length - 1 && (
          <button className="btn ok" disabled={saving || importing || processing > 0} onClick={() => save('closed', true)}>
            {canReview ? 'Cerrar y ver informe' : 'Cerrar recepción'}
          </button>
        )}
        {draft.id && (
          <button className="btn danger" disabled={importing} onClick={remove}>
            Eliminar
          </button>
        )}
      </div>
    </div>
  )
}
