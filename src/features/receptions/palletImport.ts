import type { Cell, CellValue } from 'exceljs'
import type { PalletDraft, PhotoDraft, ReceptionDraft } from '../../types'

export const MAX_PALLETS = 500

const palletHeaders = new Set([
  'palet', 'pallet', 'npalet', 'nopalet', 'ndepalet', 'nodepalet', 'nropalet', 'nrodepalet',
  'numeropalet', 'numerodepalet', 'idpalet', 'npallet', 'nopallet', 'ndepallet', 'nodepallet',
  'numeropallet', 'numerodepallet',
])
const grossHeaders = new Set(['bruto', 'brutokg', 'pesobruto', 'pesobrutokg', 'pesobrutokilos', 'grossweight', 'grossweightkg'])

function cellValue(cell: Cell): CellValue {
  return cell.result ?? cell.value
}

function headerKey(cell: Cell) {
  return String(cellValue(cell) ?? '').normalize('NFKD').toLowerCase().replace(/[^a-z]/g, '')
}

function palletNumber(cell: Cell): string {
  const value = cellValue(cell)
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    const zeroFormat = /^0+$/.test(cell.numFmt ?? '') ? cell.numFmt.length : 0
    return String(value).padStart(zeroFormat, '0')
  }
  if (value && typeof value === 'object' && 'richText' in value) {
    return value.richText.map((part) => part.text).join('').trim()
  }
  return ''
}

function grossWeight(cell: Cell): string | null {
  const value = cellValue(cell)
  const raw = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : ''
  if (!/^\d+(?:[.,]\d+)?$/.test(raw)) return null
  const weight = Number(raw.replace(',', '.'))
  // La base de datos almacena numeric(10,2); el destare usa el mismo bruto que se guardará.
  const rounded = Math.round(weight * 100) / 100
  return rounded > 0 && rounded < 100_000_000 ? String(rounded) : null
}

type ImportedPallet = { number: string; gross: string }

export async function readPalletWorkbook(bytes: ArrayBuffer): Promise<ImportedPallet[]> {
  const ExcelJS = (await import('exceljs')).default
  const workbook = new ExcelJS.Workbook()
  try {
    await workbook.xlsx.load(bytes)
  } catch {
    throw new Error('No se pudo leer el archivo. Comprueba que sea un Excel .xlsx válido.')
  }

  for (const sheet of workbook.worksheets) {
    let header = 0
    let numberColumn = 0
    let grossColumn = 0
    sheet.eachRow((row, rowIndex) => {
      if (header) return
      let number = 0
      let gross = 0
      row.eachCell((cell, column) => {
        const key = headerKey(cell)
        if (palletHeaders.has(key)) number = column
        if (grossHeaders.has(key)) gross = column
      })
      if (number && gross) {
        header = rowIndex
        numberColumn = number
        grossColumn = gross
      }
    })
    if (!header) continue

    const pallets: ImportedPallet[] = []
    const seen = new Set<string>()
    sheet.eachRow((row, index) => {
      if (index <= header) return
      const numberCell = row.getCell(numberColumn)
      const grossCell = row.getCell(grossColumn)
      const number = palletNumber(numberCell)
      const gross = grossWeight(grossCell)
      if (cellValue(numberCell) == null && cellValue(grossCell) == null) return
      if (!number || gross === null) {
        throw new Error(`Fila ${index}: indica el número de palet y un peso bruto mayor que cero en kg.`)
      }
      if (seen.has(number)) throw new Error(`Fila ${index}: el palet ${number} está repetido.`)
      seen.add(number)
      pallets.push({ number, gross })
      if (pallets.length > MAX_PALLETS) throw new Error(`El máximo es de ${MAX_PALLETS} palets por recepción.`)
    })
    if (!pallets.length) throw new Error('La hoja no tiene palets debajo de los encabezados.')
    return pallets
  }
  throw new Error('No se encontraron las columnas «N.º de palet» y «Peso bruto (kg)».')
}

/** Actualiza por número sin mover la posición de los palets ni sus fotos de origen. */
export function mergeImportedPallets(
  draft: Pick<ReceptionDraft, 'pallets' | 'boxes_per_pallet'> & { photos: Pick<PhotoDraft, 'kind' | 'palletIndex'>[] },
  imported: ImportedPallet[],
): PalletDraft[] {
  const pallets = [...draft.pallets]
  const positions = new Map<string, number>()
  const photographed = new Set(draft.photos.filter((p) => p.kind === 'origin').map((p) => p.palletIndex))
  const emptyPositions: number[] = []
  pallets.forEach((pallet, index) => {
    if (pallet.number) positions.set(pallet.number, index)
    else if (!pallet.gross.trim() && !photographed.has(index)) emptyPositions.push(index)
  })
  for (const pallet of imported) {
    const index = positions.get(pallet.number) ?? emptyPositions.shift() ?? pallets.length
    pallets[index] = { boxes: pallets[index]?.boxes ?? draft.boxes_per_pallet, ...pallet }
  }
  if (pallets.length > MAX_PALLETS) throw new Error(`La recepción superaría el máximo de ${MAX_PALLETS} palets.`)
  return pallets
}
