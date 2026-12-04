import { X } from 'lucide-react';
import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { useEffect, useRef, useState } from 'react';
import type { ImageType } from '../schemaTypes';
import { BASE_STYLE } from '../survey/surveyMapStyle';

export type MinimapTrack = {
  label: string;
  color: string;
  images: ImageType[];
  currentId: string;
};

type Feature = GeoJSON.Feature<GeoJSON.Geometry, { color: string }>;

const located = (image: ImageType) =>
  image.latitude != null && image.longitude != null;
const lngLat = (image: ImageType): [number, number] => [
  image.longitude!,
  image.latitude!,
];
const collection = (features: Feature[]): GeoJSON.FeatureCollection => ({
  type: 'FeatureCollection',
  features,
});

function toData(tracks: MinimapTrack[]) {
  const lines: Feature[] = [];
  const points: Feature[] = [];
  const current: Feature[] = [];
  for (const track of tracks) {
    const images = track.images.filter(located);
    const properties = { color: track.color };
    if (images.length > 1) {
      lines.push({
        type: 'Feature',
        properties,
        geometry: { type: 'LineString', coordinates: images.map(lngLat) },
      });
    }
    for (const image of images) {
      const feature: Feature = {
        type: 'Feature',
        properties,
        geometry: { type: 'Point', coordinates: lngLat(image) },
      };
      (image.id === track.currentId ? current : points).push(feature);
    }
  }
  return {
    lines: collection(lines),
    points: collection(points),
    current: collection(current),
  };
}

function currentPositions(tracks: MinimapTrack[]) {
  return tracks
    .map((t) => t.images.find((i) => i.id === t.currentId))
    .filter((i): i is ImageType => !!i && located(i))
    .map(lngLat);
}

export function HerdMinimap({
  tracks,
  fitKey,
  onClose,
}: {
  tracks: MinimapTrack[];
  fitKey: string;
  onClose: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [map, setMap] = useState<maplibregl.Map | null>(null);
  const fittedRef = useRef<string | null>(null);
  const followedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!containerRef.current) return;
    const m = new maplibregl.Map({
      container: containerRef.current,
      style: BASE_STYLE,
      center: [0, 0],
      zoom: 1,
      attributionControl: { compact: true },
      dragRotate: false,
      pitchWithRotate: false,
    });
    m.touchZoomRotate.disableRotation();
    m.addControl(
      new maplibregl.NavigationControl({ showCompass: false }),
      'top-left',
    );
    m.on('load', () => {
      for (const id of ['lines', 'points', 'current']) {
        m.addSource(id, { type: 'geojson', data: collection([]) });
      }
      m.addLayer({
        id: 'lines',
        type: 'line',
        source: 'lines',
        paint: {
          'line-color': ['get', 'color'],
          'line-width': 2,
          'line-opacity': 0.5,
        },
      });
      m.addLayer({
        id: 'points',
        type: 'circle',
        source: 'points',
        paint: {
          'circle-radius': 3,
          'circle-color': ['get', 'color'],
          'circle-stroke-width': 1,
          'circle-stroke-color': '#ffffff',
        },
      });
      m.addLayer({
        id: 'current',
        type: 'circle',
        source: 'current',
        paint: {
          'circle-radius': 8,
          'circle-color': ['get', 'color'],
          'circle-stroke-width': 3,
          'circle-stroke-color': '#ffffff',
        },
      });
      setMap(m);
    });
    return () => {
      m.remove();
      setMap(null);
    };
  }, []);

  useEffect(() => {
    if (!map) return;
    const data = toData(tracks);
    for (const [id, fc] of Object.entries(data)) {
      (map.getSource(id) as maplibregl.GeoJSONSource | undefined)?.setData(fc);
    }
    const positions = currentPositions(tracks);
    const ids = tracks.map((t) => t.currentId).join();
    const moved = followedRef.current !== ids;
    followedRef.current = ids;
    if (!positions.length) return;
    const bounds = new maplibregl.LngLatBounds(positions[0], positions[0]);
    positions.forEach((p) => bounds.extend(p));
    if (fittedRef.current !== fitKey) {
      fittedRef.current = fitKey;
      map.fitBounds(bounds, { padding: 50, maxZoom: 16, animate: false });
      return;
    }
    if (!moved) return;
    map.stop();
    const view = map.getBounds();
    if (positions.some((p) => !view.contains(p))) {
      map.fitBounds(bounds, { padding: 50, maxZoom: map.getZoom() });
    }
  }, [map, tracks, fitKey]);

  return (
    <div
      className='flex h-full w-full flex-col overflow-hidden rounded-lg border border-white/20 shadow-lg'
      style={{ background: '#4E5D6C', color: '#f8f9fa' }}
    >
      <div className='flex items-center gap-3 px-3 py-1.5 text-xs'>
        {tracks.map((t) => (
          <span key={t.label} className='flex items-center gap-1.5'>
            <i
              className='inline-block size-2.5 rounded-full border border-white'
              style={{ background: t.color }}
            />
            {t.label}
          </span>
        ))}
        <button
          type='button'
          onClick={onClose}
          className='ms-auto opacity-80 hover:opacity-100'
          title='Close the map'
          aria-label='Close the map'
        >
          <X size={14} />
        </button>
      </div>
      <div ref={containerRef} className='min-h-0 flex-1' />
    </div>
  );
}
