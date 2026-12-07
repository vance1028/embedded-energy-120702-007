// 页格式、镜像校验和测量配置编解码。全部为本地虚构格式。
//
// 固件页（F）：[F, 1, slot, layout, precision, needsTemp, payload(8), 0, 校验]
//   页内未用字节必须为 0；最后一字节为页校验子。
//
// 旧配置页（kind 1）：[C, 2, 1, slot, r0, r1, r2, 微瓦(2), 温度(2), 环境(2), 0, 0, 校验]
//   三个 r 是旧槽连续测量取得的原始读数，微瓦 = (r0+r1+r2) * 106。
//   温度与环境温度以 0.01 K 为单位。
//
// 新配置页（kind 2）：[C, 2, 2, slot, 来源布局, 温度(2), 环境(2), 微瓦(2), 温度模式, 补偿(2), 0, 校验]
//   温度与环境温度以 0.01 K 为单位。来源布局非零，表示它是从旧口径转换而来。
//   旧解读器只接受 kind 1；看到 kind 2 会报“旧口径页类型不符”，因此不会把
//   新口径的温度当旧读数误读。新解读器按 kind 分派，旧页也按原口径解码。

export const SLOT_PAGES = 2
export const PAGE_METERS = 106
export const CONFIG_LEGACY_KIND = 1
export const CONFIG_CONVERTED_KIND = 2

function sum(bytes, from, to) {
  let total = 0
  for (let index = from; index < to; index++) total = (total + bytes[index]) % 256
  return total
}

export function checksum(bytes, from = 0, to = bytes.length - 1) {
  return (255 - sum(bytes, from, to)) % 256
}

export function pageChecksum(page) {
  if (page.length !== 16) throw new Error('页长必须为 16')
  return page[15] === checksum(page, 0, 15)
}

// ---------- 固件页 ----------

export function makeFirmwarePage({ slot, layout, precision, needsTemp = false, payload = [] }) {
  if (!Number.isInteger(slot) || slot < 0 || slot > 255) throw new Error('槽号无效')
  if (!Number.isInteger(layout) || layout < 0 || layout > 255) throw new Error('布局无效')
  if (!Number.isInteger(precision) || precision < 0 || precision > 255) throw new Error('精度无效')
  if (payload.length > 8) throw new Error('固件页负载超过八个字节')
  if (!payload.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)) throw new Error('负载不是字节')
  const body = [70, 1, slot, layout, precision, needsTemp ? 1 : 0, ...payload, ...Array(8 - payload.length).fill(0), 0]
  return [...body, checksum(body, 0, 15)]
}

export function parseFirmwarePage(page) {
  if (!Array.isArray(page) || page.length !== 16) throw new Error('固件页长度不符')
  if (page[0] !== 70 || page[1] !== 1) throw new Error('固件页头无效')
  if (!pageChecksum(page)) throw new Error('固件页校验不符')
  if (page[14] !== 0) throw new Error('固件页保留字节非零')
  const trailing = page.slice(6 + 8, 14)
  if (trailing.some(byte => byte !== 0)) throw new Error('固件页填充非零')
  if (page[5] !== 0 && page[5] !== 1) throw new Error('固件页温度标志无效')
  return {
    slot: page[2],
    layout: page[3],
    precision: page[4],
    needsTemp: page[5] === 1,
    payload: page.slice(6, 14)
  }
}

// ---------- 配置页 ----------

function byte(value, name) {
  if (!Number.isInteger(value) || value < 0 || value > 0xFF) throw new Error(`${name} 超出字节范围`)
  return value
}

function word(value, name) {
  if (!Number.isInteger(value) || value < 0 || value > 0xFFFF) throw new Error(`${name} 超出双字节`)
  return [value >> 8, value & 0xFF]
}

export function makeLegacyConfigPage({
  slot,
  readings,
  temperatureCentiKelvin,
  ambientCentiKelvin
}) {
  if (!Array.isArray(readings) || readings.length !== 3) throw new Error('旧口径需要三个原始读数')
  const microWatt = readings.reduce((total, reading) => total + reading, 0) * PAGE_METERS
  const raw = [
    67, 2, CONFIG_LEGACY_KIND, byte(slot, '槽号'),
    ...readings.map((reading, index) => byte(reading, `读数 ${index}`)),
    ...word(microWatt, '微瓦值'),
    ...word(temperatureCentiKelvin, '温度'),
    ...word(ambientCentiKelvin, '环境温度'),
    0, 0
  ]
  const page = [...raw, checksum(raw, 0, 15)]
  if (page.length !== 16) throw new Error('配置页长度不符')
  return page
}

export function makeConvertedConfigPage({
  slot,
  fromLayout,
  temperatureCentiKelvin,
  ambientCentiKelvin,
  microWatt,
  temperatureMode = 1,
  compensation = 0
}) {
  if (!Number.isInteger(fromLayout) || fromLayout < 1 || fromLayout > 0xFF) throw new Error('来源布局无效')
  if (![0, 1, 2].includes(temperatureMode)) throw new Error('温度模式无效')
  const raw = [
    67, 2, CONFIG_CONVERTED_KIND, byte(slot, '槽号'),
    fromLayout,
    ...word(temperatureCentiKelvin, '温度'),
    ...word(ambientCentiKelvin, '环境温度'),
    ...word(microWatt, '微瓦值'),
    temperatureMode,
    ...word(compensation, '补偿'),
    0
  ]
  const page = [...raw, checksum(raw, 0, 15)]
  if (page.length !== 16) throw new Error('配置页长度不符')
  return page
}

// 旧解读器只认 kind 1，且不检查索引 13/14 的扩展字节。
export function decodeLegacy(page) {
  if (!Array.isArray(page) || page.length !== 16) throw new Error('配置页长度不符')
  if (page[0] !== 67 || page[1] !== 2) throw new Error('配置页头无效')
  if (!pageChecksum(page)) throw new Error('配置页校验不符')
  if (page[2] !== CONFIG_LEGACY_KIND) throw new Error('旧口径页类型不符')
  return {
    kind: CONFIG_LEGACY_KIND,
    slot: page[3],
    readings: [page[4], page[5], page[6]],
    microWatt: page[7] * 256 + page[8],
    temperatureCentiKelvin: page[9] * 256 + page[10],
    ambientCentiKelvin: page[11] * 256 + page[12],
    temperatureKelvin: (page[9] * 256 + page[10]) / 100,
    ambientKelvin: (page[11] * 256 + page[12]) / 100,
    temperatureMode: 0,
    fromLayout: null,
    compensation: 0
  }
}

export function decodeModern(page) {
  if (!Array.isArray(page) || page.length !== 16) throw new Error('配置页长度不符')
  if (page[0] !== 67 || page[1] !== 2) throw new Error('配置页头无效')
  if (!pageChecksum(page)) throw new Error('配置页校验不符')
  if (page[2] === CONFIG_LEGACY_KIND) return decodeLegacy(page)
  if (page[2] !== CONFIG_CONVERTED_KIND) throw new Error('配置类型无效')
  return {
    kind: CONFIG_CONVERTED_KIND,
    slot: page[3],
    fromLayout: page[4],
    temperatureCentiKelvin: page[5] * 256 + page[6],
    ambientCentiKelvin: page[7] * 256 + page[8],
    microWatt: page[9] * 256 + page[10],
    temperatureMode: page[11],
    compensation: page[12] * 256 + page[13],
    temperatureKelvin: (page[5] * 256 + page[6]) / 100,
    ambientKelvin: (page[7] * 256 + page[8]) / 100,
    readings: null
  }
}

// 旧读数按旧口径查证：原页存在且旧解读器能读出原值。
export function verifyLegacy(page, expected = {}) {
  const decoded = decodeLegacy(page)
  const issues = []
  if (expected.slot !== undefined && decoded.slot !== expected.slot) issues.push('槽号不符')
  if (expected.readings && expected.readings.some((value, index) => decoded.readings[index] !== value)) {
    issues.push('原始读数不符')
  }
  if (expected.microWatt !== undefined && decoded.microWatt !== expected.microWatt) issues.push('微瓦值不符')
  return { ok: issues.length === 0, decoded, issues }
}

// 把旧口径页转换成新口径页，保留微瓦读数与温度。
export function convertLegacyToModern(page, { slot, temperatureMode = 1, compensation = 0 } = {}) {
  const legacy = decodeLegacy(page)
  return makeConvertedConfigPage({
    slot: slot ?? legacy.slot,
    fromLayout: CONFIG_LEGACY_KIND,
    temperatureCentiKelvin: legacy.temperatureCentiKelvin,
    ambientCentiKelvin: legacy.ambientCentiKelvin,
    microWatt: legacy.microWatt,
    temperatureMode,
    compensation
  })
}

export function imageChecksum(bytes) {
  return sum(bytes, 0, bytes.length)
}
