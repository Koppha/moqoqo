import { useEffect, useMemo, useRef } from 'react'
import { Platform, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native'
import { WebView, type WebViewMessageEvent } from 'react-native-webview'
import type { RidePoint } from '../../shared/api'
import { colors } from '../theme'

// A reusable map for trips (Rides and deliveries): OpenStreetMap through Leaflet in a web view
// (react-native-maps would need a new native build). Pins go in with injectJavaScript; with `onPick`, a tap on the map
// comes back as a point. With `onCenter`, a fixed pin sits in the middle and dragging the map moves it (how ride apps
// set the pickup); the new centre comes back when the drag ends. Production should use a proper tile provider with its
// own key: tile.openstreetmap.org is for light use only (OSM tile usage policy).

export type RidePin = RidePoint & { kind: 'pickup' | 'drop' | 'stop' | 'driver' | 'car' | 'me'; label?: string }

const HTML = `<!doctype html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<style>html,body,#map{height:100%;margin:0}.leaflet-container{font:13px sans-serif}
.pin{width:18px;height:18px;border-radius:9px;border:3px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.4)}
.car{font-size:22px;line-height:22px;text-align:center;filter:drop-shadow(0 1px 2px rgba(0,0,0,.4))}</style>
</head><body><div id="map"></div>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
var map = L.map('map', { zoomControl: false }).setView([-29.315, 27.485], 13);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(map);
var layer = L.layerGroup().addTo(map), line = null, lastKey = '', centerMode = false;
var COLORS = { pickup: '#16A34A', drop: '#DC2626', stop: '#F59E0B', me: '#2563EB' };
function post(m) { window.ReactNativeWebView.postMessage(JSON.stringify(m)); }
function icon(p) {
  if (p.kind === 'driver' || p.kind === 'car') return L.divIcon({ className: '', html: '<div class="car">' + (p.kind === 'driver' ? '🚖' : '🚗') + '</div>', iconSize: [24, 24], iconAnchor: [12, 12] });
  return L.divIcon({ className: '', html: '<div class="pin" style="background:' + COLORS[p.kind] + '"></div>', iconSize: [24, 24], iconAnchor: [12, 12] });
}
window.setData = function (d) {
  centerMode = !!d.center;
  layer.clearLayers();
  if (line) { map.removeLayer(line); line = null; }
  var pts = [];
  d.pins.forEach(function (p) {
    // In centre mode the pickup is the fixed pin in the middle, drawn by the app.
    if (centerMode && p.kind === 'pickup') { pts.push([p.lat, p.lng]); return; }
    var m = L.marker([p.lat, p.lng], { icon: icon(p) }).addTo(layer);
    if (p.label) m.bindTooltip(p.label, { direction: 'top', offset: [0, -10] });
    pts.push([p.lat, p.lng]);
  });
  var route = ['pickup', 'stop', 'drop'], path = [];
  route.forEach(function (k) { d.pins.forEach(function (p) { if (p.kind === k) path.push([p.lat, p.lng]); }); });
  if (path.length > 1 && d.pins.some(function (p) { return p.kind === 'drop'; })) line = L.polyline(path, { color: '#5B2C9F', weight: 4, opacity: 0.6, dashArray: '8 8' }).addTo(map);
  // Refit only when the kinds of pins change (not on every driver move), so the map doesn't jump.
  var key = d.pins.map(function (p) { return p.kind; }).join(',') + '|' + (d.fitKey || '');
  if (key !== lastKey && pts.length) {
    lastKey = key;
    if (pts.length === 1) map.setView(pts[0], 16); else map.fitBounds(L.latLngBounds(pts).pad(0.25), { maxZoom: 16, paddingBottomRight: [0, d.padBottom || 0] });
  }
};
map.on('click', function (e) { post({ type: 'pick', lat: e.latlng.lat, lng: e.latlng.lng }); });
map.on('dragend', function () { if (centerMode) { var c = map.getCenter(); post({ type: 'center', lat: c.lat, lng: c.lng }); } });
post({ type: 'ready' });
</script></body></html>`

export function RideMap({ pins, onPick, onCenter, fitKey, padBottom, style }: {
  pins: RidePin[]
  onPick?: (p: RidePoint) => void
  /** Centre mode: a fixed pickup pin in the middle; dragging the map moves it. */
  onCenter?: (p: RidePoint) => void
  fitKey?: string
  /** Room (px) kept clear at the bottom when fitting, e.g. under a sheet. */
  padBottom?: number
  style?: StyleProp<ViewStyle>
}) {
  const web = useRef<WebView>(null)
  const ready = useRef(false)
  const data = useMemo(() => JSON.stringify({ pins, fitKey: fitKey ?? '', center: !!onCenter, padBottom: padBottom ?? 0 }), [pins, fitKey, onCenter, padBottom])
  useEffect(() => {
    if (ready.current) web.current?.injectJavaScript(`window.setData(${data}); true;`)
  }, [data])

  if (Platform.OS === 'web') {
    return <View style={[s.map, s.web, style]}><Text style={{ color: colors.muted }}>Map available in the app</Text></View>
  }

  const onMessage = (e: WebViewMessageEvent) => {
    const m = JSON.parse(e.nativeEvent.data) as { type: 'ready' } | { type: 'pick' | 'center'; lat: number; lng: number }
    if (m.type === 'ready') {
      ready.current = true
      web.current?.injectJavaScript(`window.setData(${data}); true;`)
    } else if (m.type === 'center') onCenter?.({ lat: m.lat, lng: m.lng })
    else if (onPick) onPick({ lat: m.lat, lng: m.lng })
  }
  return (
    <View style={[s.map, style]}>
      <WebView ref={web} source={{ html: HTML }} originWhitelist={['*']} onMessage={onMessage} style={{ flex: 1 }} javaScriptEnabled />
      {onCenter ? (
        <View pointerEvents="none" style={s.centerWrap}>
          <View style={s.centerPin} />
          <View style={s.centerStem} />
        </View>
      ) : null}
    </View>
  )
}

const s = StyleSheet.create({
  map: { height: 260, borderRadius: 16, overflow: 'hidden', backgroundColor: colors.border },
  web: { alignItems: 'center', justifyContent: 'center' },
  // The fixed pickup pin: its tip sits on the map's centre.
  centerWrap: { position: 'absolute', left: '50%', top: '50%', marginLeft: -11, marginTop: -34, alignItems: 'center' },
  centerPin: { width: 22, height: 22, borderRadius: 11, backgroundColor: '#16A34A', borderWidth: 4, borderColor: '#fff', elevation: 4, shadowColor: '#000', shadowOpacity: 0.3, shadowRadius: 3, shadowOffset: { width: 0, height: 1 } },
  centerStem: { width: 3, height: 12, backgroundColor: '#16A34A', borderRadius: 2 },
})
