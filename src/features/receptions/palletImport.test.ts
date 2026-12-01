import { Workbook } from 'exceljs'
import { describe, expect, it } from 'vitest'
import { palletResult } from '../../lib/calculations'
import { mergeImportedPallets, readPalletWorkbook } from './palletImport'

async function workbook(rows: (number | string | null)[][]) {
  const book = new Workbook()
  book.addWorksheet('Portada').addRow(['Pesajes de recepción'])
  const sheet = book.addWorksheet('Control')
  sheet.addRows(rows)
  sheet.getCell('B3').numFmt = '00000'
  return new Uint8Array(await book.xlsx.writeBuffer()).buffer
}

describe('importación de palets', () => {
  it('lee el encabezado en español, conserva ceros iniciales y aplica la tara de la recepción', async () => {
    const file = await workbook([
      ['Recepción'],
      ['Observación', 'N.º de palet', 'Peso bruto (kg)'],
      [null, 17, 1015.5],
      [null, 'CR-08', '1004,25'],
    ])
    const result = await readPalletWorkbook(file)
    expect(result).toEqual([
      { number: '00017', gross: '1015.5' },
      { number: 'CR-08', gross: '1004.25' },
    ])
    const pallets = mergeImportedPallets({
      pallets: [{ boxes: '80', gross: '' }],
      boxes_per_pallet: '80',
      photos: [],
    }, result)
    expect(pallets).toHaveLength(2)
    expect(palletResult(pallets[0].boxes, pallets[0].gross, {
      minKgBox: 12, tareBox: 0.5, tarePallet: 20, tareOther: 1,
    })).toMatchObject({ tare: 61, net: 954.5, ok: false })
  })

  it('rechaza números repetidos y pesos incompletos con el número de fila', async () => {
    const header = [null, 'Nº palet', 'Bruto']
    await expect(readPalletWorkbook(await workbook([header, [null, 'CR-08', 900], [null, 'CR-08', 901]])))
      .rejects.toThrow(/Fila 3.*repetido/)
    await expect(readPalletWorkbook(await workbook([header, [null, 'CR-08', '900 error']])))
      .rejects.toThrow(/Fila 2.*peso bruto/)
  })

  it('reimporta por número y conserva cajas, pesajes manuales y posiciones con fotos', () => {
    const original = {
      boxes_per_pallet: '80',
      pallets: [
        { number: 'CR-08', boxes: '76', gross: '900' },
        { boxes: '80', gross: '' },
        { boxes: '80', gross: '925' },
      ],
      photos: [{ kind: 'origin' as const, palletIndex: 1 }],
    }
    const rows = [{ number: 'CR-08', gross: '950' }, { number: 'CR-09', gross: '960' }]
    const merged = mergeImportedPallets(original, rows)
    expect(merged).toEqual([
      { number: 'CR-08', boxes: '76', gross: '950' },
      original.pallets[1],
      original.pallets[2],
      { number: 'CR-09', boxes: '80', gross: '960' },
    ])
    expect(mergeImportedPallets({ ...original, pallets: merged }, rows)).toEqual(merged)
  })
})
