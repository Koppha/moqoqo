import type { RideDriverItemDef, RideDriverItemValue, RideType } from '../../shared/api'
import type { TestServer } from './helpers'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
export const NEXT_YEAR = `${new Date().getUTCFullYear() + 1}-06-30`

/** Builds what a driver gives for the portal's items (photos uploaded as the driver), for the given ride types or keys. */
export async function driverItems(t: TestServer, token: string, opts: { types?: RideType[]; keys?: string[]; requiredOnly?: boolean } = {}): Promise<RideDriverItemValue[]> {
  const defs = (await t.call('GET', '/v1/rides/driver', undefined, token)).body.itemDefs as RideDriverItemDef[]
  const types = opts.types ?? ['express']
  const pick = defs.filter((d) => (opts.keys ? opts.keys.includes(d.key) : (!d.types.length || d.types.some((x) => types.includes(x))) && (d.required || !opts.requiredOnly)))
  const out: RideDriverItemValue[] = []
  for (const d of pick) {
    const v: RideDriverItemValue = { key: d.key }
    if (d.type === 'photo' || d.type === 'document') {
      v.uploadId = (await t.call('POST', '/v1/ecosure/uploads', { fileName: `${d.key}.png`, contentType: 'image/png', base64: PNG }, token)).body.id
    } else v.value = d.type === 'select' ? d.options![0] : d.type === 'number' ? '1' : d.type === 'date' ? '2020-01-01' : 'Yes'
    if (d.expires) v.expiresOn = NEXT_YEAR
    out.push(v)
  }
  return out
}
