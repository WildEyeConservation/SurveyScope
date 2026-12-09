import * as maplibregl from 'maplibre-gl';
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useNavigate } from 'react-router-dom';

import 'maplibre-gl/dist/maplibre-gl.css';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  ChevronLeft,
  ChevronRight,
  RotateCcw,
  SearchCheck,
  Undo2,
} from 'lucide-react';
import { isEligibleForQCSample } from '../shared/annotationCorrection';
import {
  isAnnotationOnEffort,
  OUTSIDE_SURVEY_AREA,
} from '../shared/boundaryStatus';
import { QC_REVIEW_SOURCE } from '../shared/qcReviewSample';
import { applyReviewMarkerStyle } from './activeMarkerStyle';
import type { Schema } from './amplify/client-schema';
import { isMarkedOutside, outsideBoundaryFields } from './annotationBoundary';
import { canTrackCorrections } from './annotationCorrection';
import {
  ContextMenuOverlay,
  type MenuState,
} from './annotator/AnnotatorOverlays';
import ChangeCategoryModal from './ChangeCategoryModal';
import { GlobalContext, UserContext } from './Context';
import { fetchChainMembers } from './exploreChainEdits';
import {
  ensureFalsePositiveCategory,
  isFalsePositiveName,
} from './falsePositiveCategory';
import {
  fetchInfoTagDataForSet,
  formatInfoTagsForDisplay,
  infoTagNamesFor,
} from './infoTags';
import { recordWorkflowTask } from './recordWorkflowTask';
import { reviewWorkflowTask } from './reviewWorkflowTask';
import { LabelPeek } from './species-notebook';
import { getTileBlob, imageTileContext } from './StorageLayer';
import { DEFAULT_ZOOM_OFFSET } from './survey/zoomPreview';
import { useInsidePreviousImage } from './useInsidePreviousImage';
import { findShortcutMatch, formatShortcutKey } from './utils/hotkeys';

// ── Constants ──

const TILE_SIZE = 256;
const SOURCE_MARKER = 'qc-marker';
const LAYER_MARKER_LABEL = 'qc-marker-label';
const SOURCE_OTHER_ANNOTATIONS = 'qc-other-annotations';
const LAYER_OTHER_ANNOTATIONS = 'qc-other-annotations-circles';
const SOURCE_ADDED = 'qc-added';
const LAYER_ADDED = 'qc-added-circles';
const LAYER_ADDED_LABEL = 'qc-added-labels';

export type AddedAnnotation = {
  id: string;
  x: number;
  y: number;
  categoryId: string;
  obscured?: boolean;
  // Kept so stale snapshots on other cards stay hidden.
  removed?: boolean;
};

type CategoryOption = {
  id: string;
  name: string;
  shortcutKey: string | null;
};

type AnnotationData = {
  id: string;
  annotationSetId: string;
  imageId: string;
  categoryId: string;
  x: number;
  y: number;
};

type QCReviewProps = {
  // From SQS message body (spread by TaskBuffer)
  annotation: AnnotationData;
  queueId: string;
  message_id: string;
  ack?: () => Promise<void>;
  next?: () => void;
  prev?: () => void;
  visible: boolean;
  // Passed through by TaskBuffer from QCReviewTask
  categories: CategoryOption[];
  setCategories: React.Dispatch<React.SetStateAction<CategoryOption[]>>;
  projectId?: string;
  annotationSetId?: string;
  group?: string;
  queueZoom: number | null;
  setQueueZoom: (zoom: number | null) => void;
  adminMemberships?: { projectId: string; queueId: string }[];
  legendCollapsed: boolean;
  setLegendCollapsed: (collapsed: boolean) => void;
  ownerName: (owner: string) => string;
  addMode: boolean;
  setAddMode: (addMode: boolean) => void;
  addCategoryId: string | null;
  setAddCategoryId: (categoryId: string) => void;
  // Shared by imageId so every buffered task on an image shows them.
  addedByImage: Record<string, AddedAnnotation[]>;
  setAddedByImage: React.Dispatch<
    React.SetStateAction<Record<string, AddedAnnotation[]>>
  >;
  // Preloaded tasks may miss recent reviews.
  ownReviews: Record<string, string>;
  recordOwnReview: (annotationId: string, reviewCatId: string) => void;
};

export default function QCAnnotationReview({
  annotation,
  queueId,
  ack,
  next,
  prev,
  visible,
  categories,
  setCategories,
  projectId,
  annotationSetId,
  group,
  queueZoom,
  setQueueZoom,
  adminMemberships,
  legendCollapsed,
  setLegendCollapsed,
  ownerName,
  addMode,
  setAddMode,
  addCategoryId: chosenAddCategoryId,
  setAddCategoryId,
  addedByImage,
  setAddedByImage,
  ownReviews,
  recordOwnReview,
}: QCReviewProps) {
  const { client } = useContext(GlobalContext)!;
  const { user } = useContext(UserContext)!;
  const navigate = useNavigate();

  // ── Image data ──
  const [image, setImage] = useState<Schema['Image']['type'] | null>(null);
  const [sourceKey, setSourceKey] = useState<string | undefined>(undefined);

  // ── MapLibre state ──
  const containerRef = useRef<HTMLDivElement>(null);
  const [map, setMap] = useState<maplibregl.Map | null>(null);
  const loadedTilesRef = useRef<Set<string>>(new Set());
  const blobUrlsRef = useRef<string[]>([]);
  const cancelledRef = useRef(false);
  const mainMarkerRef = useRef<maplibregl.Marker | null>(null);
  const hoverPopupRef = useRef<maplibregl.Popup | null>(null);
  const visibleAtRef = useRef<number | null>(null);
  const readyAtRef = useRef<number | null>(null);
  const statsMapRef = useRef<maplibregl.Map | null>(null);
  useEffect(() => {
    if (visible) visibleAtRef.current = Date.now();
  }, [visible]);

  // ── Marker position (draggable) ──
  const [markerPosition, setMarkerPosition] = useState<{
    x: number;
    y: number;
  }>({
    x: annotation.x,
    y: annotation.y,
  });

  // ── Other annotations on this image ──
  const [otherAnnotations, setOtherAnnotations] = useState<
    Array<{
      id: string;
      x: number;
      y: number;
      categoryId: string;
      originalCategoryId: string | null;
      reviewCatId: string | null;
      reviewed: boolean;
      owner: string | null;
      outsideBoundary: boolean;
      infoTags: string[];
    }>
  >([]);
  const [hasInfoTags, setHasInfoTags] = useState(false);
  const hasInfoTagsRef = useRef(false);
  useEffect(() => {
    hasInfoTagsRef.current = hasInfoTags;
  }, [hasInfoTags]);

  // ── Zoom state ──
  const baseZoomRef = useRef<number | null>(null);
  const [zoomOffset, setZoomOffset] = useState<number>(() => {
    if (queueId) {
      const stored = localStorage.getItem(`qcDefaultZoom-${queueId}`);
      if (stored != null) return Number(stored);
    }
    return queueZoom ?? DEFAULT_ZOOM_OFFSET;
  });
  const [hasLocalZoom, setHasLocalZoom] = useState<boolean>(() => {
    return queueId
      ? localStorage.getItem(`qcDefaultZoom-${queueId}`) != null
      : false;
  });

  // ── UI state ──
  const [hideMarker, setHideMarker] = useState(false);

  // ── Add mode ──
  const addCategoryId = chosenAddCategoryId ?? annotation.categoryId;
  const added = useMemo(
    () => addedByImage[annotation.imageId] ?? [],
    [addedByImage, annotation.imageId],
  );
  const shown = useMemo(() => added.filter((a) => !a.removed), [added]);
  const setAdded = useCallback(
    (update: (prev: AddedAnnotation[]) => AddedAnnotation[]) =>
      setAddedByImage((prev) => ({
        ...prev,
        [annotation.imageId]: update(prev[annotation.imageId] ?? []),
      })),
    [setAddedByImage, annotation.imageId],
  );
  const addModeRef = useRef(addMode);
  useEffect(() => {
    addModeRef.current = addMode;
  }, [addMode]);
  const lastAddRef = useRef(0);
  const pointerRef = useRef<maplibregl.Point | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [relabelTarget, setRelabelTarget] = useState<AddedAnnotation | null>(
    null,
  );
  const { status: overlapStatus, insidePreviousImage } = useInsidePreviousImage(
    annotation.imageId,
    addMode && visible,
  );

  // ── Review state (tracks what the user chose, persists across undo) ──
  const [reviewedCatId, setReviewedCatId] = useState<string | null>(null);

  // ── Waiting state for empty queue ──
  const [waiting, setWaiting] = useState(false);
  const [secondsRemaining, setSecondsRemaining] = useState(60);
  const waitingTimerRef = useRef<number | undefined>(undefined);
  const countdownRef = useRef<number | undefined>(undefined);

  // When next becomes available while waiting, cancel the timer.
  useEffect(() => {
    if (next && waiting) {
      if (waitingTimerRef.current) clearTimeout(waitingTimerRef.current);
      if (countdownRef.current) clearInterval(countdownRef.current);
      waitingTimerRef.current = undefined;
      countdownRef.current = undefined;
      setWaiting(false);
      setSecondsRemaining(60);
    }
  }, [next, waiting]);

  useEffect(() => {
    return () => {
      if (waitingTimerRef.current) clearTimeout(waitingTimerRef.current);
      if (countdownRef.current) clearInterval(countdownRef.current);
    };
  }, []);

  // The label to display: if reviewed, show the reviewed category; otherwise original.
  const displayCategoryId = reviewedCatId ?? annotation.categoryId;
  const displayCategory = categories.find((c) => c.id === displayCategoryId);

  // ── False Positive logic ──
  const existingFpCategory = useMemo(
    () => categories.find((c) => isFalsePositiveName(c.name)),
    [categories],
  );
  const fpHotkey = existingFpCategory ? existingFpCategory.shortcutKey : '+';
  const fpLabel = `False Positive (${fpHotkey ? formatShortcutKey(fpHotkey) : '+/='})`;
  const [creatingFp, setCreatingFp] = useState(false);

  // Filter false positive category from legend if it exists
  const legendCategories = useMemo(
    () =>
      existingFpCategory
        ? categories.filter((c) => c.id !== existingFpCategory.id)
        : categories,
    [categories, existingFpCategory],
  );

  // ── Reset marker position when the annotation changes ──
  useEffect(() => {
    setMarkerPosition({ x: annotation.x, y: annotation.y });
  }, [annotation.id, annotation.x, annotation.y]);

  // ── Fetch other annotations on the same image ──
  useEffect(() => {
    if (!annotation.imageId || !annotation.annotationSetId) return;
    let mounted = true;
    Promise.all([
      client.models.Annotation.annotationsByImageIdAndSetId(
        {
          imageId: annotation.imageId,
          setId: { eq: annotation.annotationSetId },
        },
        {
          limit: 10000,
          selectionSet: [
            'id',
            'x',
            'y',
            'categoryId',
            'reviewCatId',
            'reviewedBy',
            'owner',
            ...(canTrackCorrections() ? (['originalCategoryId'] as const) : []),
            ...outsideBoundaryFields<'id'>(),
          ],
        },
      ),
      fetchInfoTagDataForSet(client, annotation.annotationSetId),
    ]).then(([{ data }, infoTagData]) => {
      if (!mounted || !data) return;
      setHasInfoTags(infoTagData.nameById.size > 0);
      setOtherAnnotations(
        data
          .filter((a) => a.id !== annotation.id)
          .map((a) => ({
            id: a.id,
            x: a.x,
            y: a.y,
            categoryId: a.categoryId,
            originalCategoryId:
              'originalCategoryId' in a
                ? ((a as { originalCategoryId?: string | null })
                    .originalCategoryId ?? null)
                : null,
            reviewCatId: a.reviewCatId ?? null,
            reviewed: !!a.reviewedBy,
            owner: a.owner ?? null,
            outsideBoundary: isMarkedOutside(a),
            infoTags: infoTagNamesFor(infoTagData, a.id),
          })),
      );
    });
    return () => {
      mounted = false;
    };
  }, [annotation.id, annotation.imageId, annotation.annotationSetId, client]);

  // ── Fetch image + sourceKey ──
  useEffect(() => {
    if (!annotation.imageId) return;
    let mounted = true;

    client.models.Image.get(
      { id: annotation.imageId },
      { selectionSet: ['id', 'width', 'height', 'boundaryStatus'] },
    ).then(({ data }) => {
      if (!mounted || !data) return;
      setImage(data);
    });

    client.models.ImageFile.imagesByimageId({
      imageId: annotation.imageId,
    }).then(({ data }) => {
      if (!mounted) return;
      const jpeg = data?.find((f) => f.type === 'image/jpeg');
      if (jpeg) setSourceKey(jpeg.key);
    });

    return () => {
      mounted = false;
    };
  }, [annotation.imageId, client]);

  // ── MapLibre coordinate helpers ──
  const scale = useMemo(
    () => (image ? 0.1 / Math.max(image.width, image.height) : undefined),
    [image],
  );

  const px2lngLat = useCallback(
    (x: number, y: number): [number, number] =>
      scale ? [x * scale, -y * scale] : [0, 0],
    [scale],
  );

  // ── Update main marker position + label on state changes ──
  useEffect(() => {
    if (!map || !scale) return;
    const source = map.getSource(SOURCE_MARKER) as
      maplibregl.GeoJSONSource | undefined;
    if (!source) return;
    source.setData({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { label: displayCategory?.name ?? 'Unknown' },
          geometry: {
            type: 'Point',
            coordinates: px2lngLat(markerPosition.x, markerPosition.y),
          },
        },
      ],
    });
    if (mainMarkerRef.current) {
      mainMarkerRef.current.setLngLat(
        px2lngLat(markerPosition.x, markerPosition.y),
      );
    }
  }, [
    map,
    scale,
    displayCategoryId,
    markerPosition,
    px2lngLat,
    displayCategory?.name,
  ]);

  // ── Sync other-annotations source data ──
  useEffect(() => {
    if (!map || !scale) return;
    const source = map.getSource(SOURCE_OTHER_ANNOTATIONS) as
      maplibregl.GeoJSONSource | undefined;
    if (!source) return;
    const addedIds = new Set(added.map((a) => a.id));
    source.setData({
      type: 'FeatureCollection',
      features: otherAnnotations
        .filter((a) => !addedIds.has(a.id))
        .map((a) => {
          const reviewCatId = ownReviews[a.id] ?? a.reviewCatId;
          const baseCatId = a.originalCategoryId ?? a.categoryId;
          const activeCatId = reviewCatId ?? a.categoryId;
          return {
            type: 'Feature',
            properties: {
              label:
                categories.find((c) => c.id === baseCatId)?.name ?? 'Unknown',
              reviewedLabel:
                activeCatId !== baseCatId
                  ? (categories.find((c) => c.id === activeCatId)?.name ??
                    'Unknown')
                  : '',
              reviewed: a.reviewed || a.id in ownReviews,
              annotator: a.owner ? ownerName(a.owner) : '',
              infoTags: JSON.stringify(a.infoTags),
              outside: !isAnnotationOnEffort(
                image?.boundaryStatus,
                a.outsideBoundary,
              ),
            },
            geometry: {
              type: 'Point',
              coordinates: px2lngLat(a.x, a.y),
            },
          };
        }),
    });
  }, [
    map,
    otherAnnotations,
    added,
    ownReviews,
    ownerName,
    categories,
    image,
    px2lngLat,
    scale,
  ]);

  useEffect(() => {
    if (!map || !scale) return;
    const source = map.getSource(SOURCE_ADDED) as
      maplibregl.GeoJSONSource | undefined;
    if (!source) return;
    source.setData({
      type: 'FeatureCollection',
      features: shown.map((a) => ({
        type: 'Feature',
        properties: {
          id: a.id,
          label:
            categories.find((c) => c.id === a.categoryId)?.name ?? 'Unknown',
        },
        geometry: { type: 'Point', coordinates: px2lngLat(a.x, a.y) },
      })),
    });
  }, [map, shown, categories, px2lngLat, scale]);

  // ── Tile loading ──
  const updateVisibleTiles = useCallback(
    async (m: maplibregl.Map | null) => {
      if (!m || !sourceKey || !image || cancelledRef.current || !scale) return;

      const maxDim = Math.max(image.width, image.height);
      const maxZ = Math.ceil(Math.log2(maxDim / TILE_SIZE));
      const pyramidSize = TILE_SIZE * Math.pow(2, maxZ);

      const mapZoom = m.getZoom();
      const degPerPxAtZoom0 = 360 / 256;
      const currentDegPerPx = degPerPxAtZoom0 / Math.pow(2, mapZoom);
      const targetTilePxPerDeg = 1 / (currentDegPerPx * 0.75);
      const target2z = (targetTilePxPerDeg * pyramidSize * scale) / TILE_SIZE;
      const z = Math.max(0, Math.min(maxZ, Math.round(Math.log2(target2z))));

      const tileCoverage = pyramidSize / Math.pow(2, z);
      const cols = Math.ceil(image.width / tileCoverage);
      const rows = Math.ceil(image.height / tileCoverage);
      const bounds = m.getBounds();
      const pendingTiles: Promise<void>[] = [];
      let addedTiles = 0;

      for (let row = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++) {
          const sourceId = `tile-${z}-${row}-${col}`;
          if (loadedTilesRef.current.has(sourceId)) continue;

          const x0 = col * tileCoverage;
          const y0 = row * tileCoverage;
          const x1 = (col + 1) * tileCoverage;
          const y1 = (row + 1) * tileCoverage;

          const c1 = px2lngLat(x0, y0);
          const c2 = px2lngLat(x1, y1);
          const tileBounds = new maplibregl.LngLatBounds(
            [Math.min(c1[0], c2[0]), Math.min(c1[1], c2[1])],
            [Math.max(c1[0], c2[0]), Math.max(c1[1], c2[1])],
          );

          const isVisible =
            bounds &&
            bounds.getWest() <= tileBounds.getEast() &&
            bounds.getEast() >= tileBounds.getWest() &&
            bounds.getSouth() <= tileBounds.getNorth() &&
            bounds.getNorth() >= tileBounds.getSouth();

          if (isVisible) {
            loadedTilesRef.current.add(sourceId);
            const path = `slippymaps/${sourceKey}/${z}/${row}/${col}.png`;
            pendingTiles.push(
              getTileBlob(path, imageTileContext(image))
                .then((blob) => {
                  if (cancelledRef.current) return;
                  const url = URL.createObjectURL(blob);
                  blobUrlsRef.current.push(url);

                  if (m.getSource(sourceId)) return;
                  m.addSource(sourceId, {
                    type: 'image',
                    url,
                    coordinates: [
                      px2lngLat(x0, y0),
                      px2lngLat(x1, y0),
                      px2lngLat(x1, y1),
                      px2lngLat(x0, y1),
                    ],
                  });

                  let beforeId: string = LAYER_MARKER_LABEL;
                  const layers = m.getStyle().layers || [];
                  for (const layer of layers) {
                    if (layer.id.startsWith('layer-')) {
                      const layerZ = parseInt(layer.id.split('-')[1], 10);
                      if (layerZ > z) {
                        beforeId = layer.id;
                        break;
                      }
                    }
                  }

                  m.addLayer(
                    {
                      id: `layer-${z}-${row}-${col}`,
                      type: 'raster',
                      source: sourceId,
                      paint: { 'raster-fade-duration': 0 },
                    },
                    beforeId,
                  );
                  addedTiles += 1;
                })
                .catch(() => {
                  loadedTilesRef.current.delete(sourceId);
                }),
            );
          }
        }
      }
      if (pendingTiles.length > 0 && readyAtRef.current === null) {
        await Promise.all(pendingTiles);
        if (
          addedTiles > 0 &&
          statsMapRef.current === m &&
          readyAtRef.current === null
        ) {
          m.once('idle', () => {
            if (statsMapRef.current === m && readyAtRef.current === null) {
              readyAtRef.current = Date.now();
            }
          });
        }
      }
    },
    [sourceKey, image, px2lngLat, scale],
  );

  // ── Initialize map ──
  useEffect(() => {
    if (!containerRef.current || !image || !sourceKey || !scale) return;
    cancelledRef.current = false;
    loadedTilesRef.current = new Set();
    blobUrlsRef.current = [];

    const m = new maplibregl.Map({
      container: containerRef.current,
      style: {
        version: 8,
        glyphs: 'https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf',
        sources: {},
        layers: [],
      },
      center: px2lngLat(annotation.x, annotation.y),
      zoom: 3,
      minZoom: -20,
      maxZoom: 22,
      renderWorldCopies: false,
      attributionControl: false,
      dragRotate: false,
      pitchWithRotate: false,
      touchZoomRotate: true,
    });

    m.addControl(
      new maplibregl.NavigationControl({
        showCompass: false,
        showZoom: true,
        visualizePitch: false,
      }),
      'top-left',
    );

    m.touchZoomRotate.disableRotation();

    statsMapRef.current = m;
    m.on('load', () => {
      // Annotation marker source + layers
      m.addSource(SOURCE_MARKER, {
        type: 'geojson',
        data: {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: {
                label: displayCategory?.name ?? 'Unknown',
              },
              geometry: {
                type: 'Point',
                coordinates: px2lngLat(annotation.x, annotation.y),
              },
            },
          ],
        },
      });

      m.addLayer({
        id: LAYER_MARKER_LABEL,
        type: 'symbol',
        source: SOURCE_MARKER,
        layout: {
          'text-field': ['get', 'label'],
          'text-size': 14,
          'text-offset': [0, -1.5],
          'text-allow-overlap': true,
          'text-ignore-placement': true,
          'text-font': ['Open Sans Regular'],
        },
        paint: {
          'text-color': '#ffffff',
          'text-halo-color': 'rgba(0,0,0,0.8)',
          'text-halo-width': 2,
        },
      });

      // Other annotations source + layer (read-only, hover tooltip).
      m.addSource(SOURCE_OTHER_ANNOTATIONS, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      m.addLayer({
        id: LAYER_OTHER_ANNOTATIONS,
        type: 'circle',
        source: SOURCE_OTHER_ANNOTATIONS,
        paint: {
          'circle-radius': 6,
          'circle-color': ['case', ['get', 'reviewed'], '#00c853', '#ff1744'],
          'circle-stroke-color': '#000000',
          'circle-stroke-width': 1,
        },
      });

      m.addSource(SOURCE_ADDED, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      m.addLayer({
        id: LAYER_ADDED,
        type: 'circle',
        source: SOURCE_ADDED,
        paint: {
          'circle-radius': 7,
          'circle-color': '#ffd600',
          'circle-stroke-color': '#000000',
          'circle-stroke-width': 1.5,
        },
      });
      m.addLayer({
        id: LAYER_ADDED_LABEL,
        type: 'symbol',
        source: SOURCE_ADDED,
        layout: {
          'text-field': ['get', 'label'],
          'text-size': 12,
          'text-offset': [0, -1.5],
          'text-allow-overlap': true,
          'text-font': ['Open Sans Regular'],
        },
        paint: {
          'text-color': '#ffd600',
          'text-halo-color': 'rgba(0,0,0,0.8)',
          'text-halo-width': 2,
        },
      });

      const hoverPopup = new maplibregl.Popup({
        closeButton: false,
        closeOnClick: false,
        offset: 8,
      });
      hoverPopupRef.current = hoverPopup;

      m.on('mouseenter', LAYER_OTHER_ANNOTATIONS, (e) => {
        m.getCanvas().style.cursor = 'pointer';
        const feat = e.features?.[0];
        if (!feat) return;
        if (feat.geometry.type !== 'Point') return;
        const coords = feat.geometry.coordinates.slice() as [number, number];
        const label = String(feat.properties?.label ?? '');
        const reviewedLabel = String(feat.properties?.reviewedLabel ?? '');
        const escaped = (reviewedLabel ? `${label} → ${reviewedLabel}` : label)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
        const reviewed = !!feat.properties?.reviewed;
        const statusColor = reviewed ? '#00c853' : '#ff1744';
        const statusText = reviewed ? 'Reviewed' : 'Unreviewed';
        let infoTagNames: string[] = [];
        try {
          infoTagNames = JSON.parse(String(feat.properties?.infoTags ?? '[]'));
        } catch {
          infoTagNames = [];
        }
        const tagText = formatInfoTagsForDisplay(infoTagNames) || '—';
        const escapedTags = tagText
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
        const annotator = String(feat.properties?.annotator ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
        const outside = feat.properties?.outside
          ? `<div style="font-size:11px;font-weight:600">${OUTSIDE_SURVEY_AREA}</div>`
          : '';
        hoverPopup
          .setLngLat(coords)
          .setHTML(
            `<div style="color:#000"><div>${escaped}</div>` +
              outside +
              `<div style="color:${statusColor};font-weight:600;font-size:11px">${statusText}</div>` +
              (annotator
                ? `<div style="font-size:11px">By: ${annotator}</div>`
                : '') +
              `${hasInfoTagsRef.current ? `<div style="font-size:11px">Tags: ${escapedTags}</div>` : ''}</div>`,
          )
          .addTo(m);
      });
      m.on('mouseleave', LAYER_OTHER_ANNOTATIONS, () => {
        m.getCanvas().style.cursor = addModeRef.current ? 'crosshair' : '';
        hoverPopup.remove();
      });

      // The active-marker dot, which doubles as the drag handle for moving
      // the annotation.
      const handleEl = document.createElement('div');
      applyReviewMarkerStyle(handleEl);
      const mainMarker = new maplibregl.Marker({
        element: handleEl,
        draggable: true,
        anchor: 'center',
      })
        .setLngLat(px2lngLat(annotation.x, annotation.y))
        .addTo(m);
      mainMarkerRef.current = mainMarker;

      mainMarker.on('drag', () => {
        const ll = mainMarker.getLngLat();
        const src = m.getSource(SOURCE_MARKER) as
          maplibregl.GeoJSONSource | undefined;
        if (!src) return;
        src.setData({
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: { label: displayCategory?.name ?? 'Unknown' },
              geometry: { type: 'Point', coordinates: [ll.lng, ll.lat] },
            },
          ],
        });
      });
      mainMarker.on('dragend', () => {
        if (!scale) return;
        const ll = mainMarker.getLngLat();
        setMarkerPosition({
          x: Math.round(ll.lng / scale),
          y: Math.round(-ll.lat / scale),
        });
      });

      // Compute the zoom level that fits the whole image, then add the offset.
      const imageBounds = new maplibregl.LngLatBounds(
        px2lngLat(0, image.height),
        px2lngLat(image.width, 0),
      );
      // Measured without moving, so no whole-image tiles load.
      const baseZoom =
        m.cameraForBounds(imageBounds, { padding: 20 })?.zoom ?? m.getZoom();
      baseZoomRef.current = baseZoom;
      const targetZoom = baseZoom + zoomOffset;

      m.jumpTo({
        center: px2lngLat(annotation.x, annotation.y),
        zoom: targetZoom,
      });

      updateVisibleTiles(m);
      setMap(m);
    });

    const onMoveEnd = () => updateVisibleTiles(m);
    m.on('moveend', onMoveEnd);

    return () => {
      cancelledRef.current = true;
      statsMapRef.current = null;
      if (mainMarkerRef.current) {
        mainMarkerRef.current.remove();
        mainMarkerRef.current = null;
      }
      if (hoverPopupRef.current) {
        hoverPopupRef.current.remove();
        hoverPopupRef.current = null;
      }
      m.remove();
      setMap(null);
      blobUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [image?.id, sourceKey, scale, zoomOffset]);

  // ── Toggle marker visibility on Tab hold ──
  useEffect(() => {
    if (!map || !visible) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        setHideMarker(true);
      }
    };
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Tab') setHideMarker(false);
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      setHideMarker(false);
    };
  }, [map, visible]);

  // The marker is an HTML element; everything else is a map layer.
  useEffect(() => {
    if (!map) return;
    const element = mainMarkerRef.current?.getElement();
    if (element) element.style.visibility = hideMarker ? 'hidden' : '';
    for (const layer of [
      LAYER_MARKER_LABEL,
      LAYER_OTHER_ANNOTATIONS,
      LAYER_ADDED,
      LAYER_ADDED_LABEL,
    ]) {
      if (map.getLayer(layer)) {
        map.setLayoutProperty(
          layer,
          'visibility',
          hideMarker ? 'none' : 'visible',
        );
      }
    }
  }, [hideMarker, map]);

  // ── Save helpers ──

  const incrementObservedCount = useCallback(async () => {
    if (!queueId) return;
    try {
      await client.mutations.incrementQueueCount({ id: queueId });
    } catch (err) {
      console.error('Failed to increment observedCount', err);
    }
  }, [client, queueId]);

  const fetchExistingAnnotation = useCallback(async (): Promise<{
    categoryId: string;
    reviewedBy: string | null;
    reviewCatId: string | null;
    originalCategoryId: string | null;
    correctedBy: string | null;
    objectId: string | null;
    oov: boolean | null;
    source: string | null;
  } | null> => {
    const track = canTrackCorrections();
    const { data, errors } = await client.models.Annotation.get(
      { id: annotation.id },
      {
        selectionSet: [
          'id',
          'categoryId',
          'reviewedBy',
          'reviewCatId',
          'objectId',
          'oov',
          'source',
          ...(track ? (['originalCategoryId', 'correctedBy'] as const) : []),
        ],
      },
    );
    if (errors?.length) {
      throw new Error(
        `Failed to load annotation before review: ${errors
          .map((e) => e.message)
          .join('; ')}`,
      );
    }
    if (!data) return null;
    const extra = data as {
      originalCategoryId?: string | null;
      correctedBy?: string | null;
    };
    return {
      categoryId: data.categoryId,
      reviewedBy: data.reviewedBy ?? null,
      reviewCatId: data.reviewCatId ?? null,
      objectId: data.objectId ?? null,
      oov: data.oov ?? null,
      source: data.source ?? null,
      originalCategoryId: track ? (extra.originalCategoryId ?? null) : null,
      correctedBy: track ? (extra.correctedBy ?? null) : null,
    };
  }, [client, annotation.id]);

  // The SQS message must only be deleted once the review is durably stored.
  // Acknowledging alongside the write meant a failed write still discarded the
  // task, losing the review silently instead of letting it be redelivered.
  const commitReview = useCallback(
    async (reviewCatId: string, falsePositive = false) => {
      const submittedAt = Date.now();
      const existing = await fetchExistingAnnotation();
      if (!existing) {
        await ack?.();
        return;
      }
      const existingReviewer = existing.reviewedBy;
      // Re-review by the same user is legitimate (an undo, or a redelivery
      // after a failed acknowledgement); another user's review is not.
      if (existingReviewer && existingReviewer !== user.userId) {
        await ack?.();
        return;
      }
      // If manually edited or chain-relabelled after this queue message was
      // created, ack without overwriting the newer edit.
      if (!existingReviewer && !isEligibleForQCSample(existing)) {
        await ack?.();
        return;
      }

      const annotatorCategoryId =
        existing.originalCategoryId ?? annotation.categoryId;
      const isFpReview =
        falsePositive || reviewCatId === existingFpCategory?.id;
      const task = reviewWorkflowTask({
        queueId,
        annotationId: annotation.id,
        originalCategoryId: annotatorCategoryId,
        reviewCategoryId: reviewCatId,
        falsePositive: isFpReview,
        visibleAt: visibleAtRef.current,
        readyAt: readyAtRef.current,
        submittedAt,
      });

      const trackCorrections = canTrackCorrections();
      const preserveOriginal =
        trackCorrections &&
        (Boolean(existing.originalCategoryId) ||
          reviewCatId !== annotatorCategoryId);

      // Only overwrite `categoryId` (and propagate to chain siblings) when the
      // backend supports `originalCategoryId`; otherwise keep legacy behavior
      // so the annotator's original label is never lost before backend deploy.
      const { data, errors } = await client.models.Annotation.update({
        id: annotation.id,
        ...(trackCorrections ? { categoryId: reviewCatId } : {}),
        reviewCatId,
        reviewedBy: user.userId,
        ...(preserveOriginal
          ? { originalCategoryId: annotatorCategoryId }
          : {}),
        x: markerPosition.x,
        y: markerPosition.y,
      });
      // The client resolves with errors rather than throwing, so an unchecked
      // await would look identical to a successful save.
      if (!data) {
        throw new Error(
          `Failed to save review: ${
            errors?.map((error) => error.message).join('; ') ||
            'no row returned'
          }`,
        );
      }

      // Propagate to unreviewed chain siblings on a real label change or a
      // re-review (undo), never on a first Approve and never overwriting a
      // sibling that already has its own direct review.
      const shouldPropagate =
        reviewCatId !== annotatorCategoryId || Boolean(existingReviewer);
      if (trackCorrections && shouldPropagate && annotation.annotationSetId) {
        try {
          const members = await fetchChainMembers(
            client,
            {
              id: annotation.id,
              imageId: annotation.imageId,
              setId: annotation.annotationSetId,
              categoryId: annotatorCategoryId,
              objectId: existing.objectId,
              originalCategoryId: existing.originalCategoryId,
            },
            annotation.annotationSetId,
          );
          const others = members.filter(
            (m) => m.id !== annotation.id && !m.reviewCatId,
          );
          if (others.length > 0) {
            await Promise.all(
              others.map((m) => {
                if (m.categoryId === reviewCatId) return Promise.resolve();
                const origId = m.originalCategoryId || m.categoryId;
                return client.models.Annotation.update({
                  id: m.id,
                  categoryId: reviewCatId,
                  originalCategoryId: origId,
                });
              }),
            );
          }
        } catch (err) {
          console.error('Failed to propagate review label across chain', err);
        }
      }

      recordOwnReview(annotation.id, reviewCatId);

      // Queue progress counts each annotation once; a re-review must not
      // advance it again.
      if (!existingReviewer) {
        await incrementObservedCount();
      }

      await recordWorkflowTask(client, task);
      await ack?.();
    },
    [
      client,
      annotation.id,
      annotation.imageId,
      annotation.annotationSetId,
      annotation.categoryId,
      queueId,
      existingFpCategory?.id,
      ack,
      user.userId,
      markerPosition,
      fetchExistingAnnotation,
      incrementObservedCount,
      recordOwnReview,
    ],
  );

  const handleApprove = useCallback(() => {
    setReviewedCatId(annotation.categoryId);

    // Navigation still is not blocked on the network; the commit runs in the
    // background, but its steps are ordered so a failure leaves the task on
    // the queue to be redelivered.
    void commitReview(annotation.categoryId).catch((err) =>
      console.error('Failed to approve annotation', err),
    );

    if (next) {
      next();
    } else {
      startWaiting();
    }
  }, [annotation, commitReview, next]);

  const handleRelabel = useCallback(
    (newCategoryId: string) => {
      setReviewedCatId(newCategoryId);

      void commitReview(newCategoryId).catch((err) =>
        console.error('Failed to relabel annotation', err),
      );

      if (next) {
        next();
      } else {
        startWaiting();
      }
    },
    [commitReview, next],
  );

  const startWaiting = useCallback(() => {
    if (waiting || waitingTimerRef.current) return;
    setWaiting(true);
    setSecondsRemaining(60);
    countdownRef.current = window.setInterval(() => {
      setSecondsRemaining((prev) => {
        if (prev <= 1) {
          if (countdownRef.current) clearInterval(countdownRef.current);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    waitingTimerRef.current = window.setTimeout(() => {
      setWaiting(false);
      waitingTimerRef.current = undefined;
      if (countdownRef.current) clearInterval(countdownRef.current);
      alert(
        'No new work was loaded. The job appears to be complete. Thank you for your contribution!',
      );
      navigate('/surveys');
    }, 60000);
  }, [waiting, navigate]);

  const saveDefaultZoom = useCallback(async () => {
    if (!map) return;
    const currentZoom = map.getZoom();
    const base = baseZoomRef.current;
    if (base == null) return;
    const newOffset = Math.round(currentZoom - base);

    if (!hasLocalZoom) {
      // Check if admin on this project — offer to save for everyone
      const isAdmin = adminMemberships?.some((m) => m.projectId === projectId);
      if (isAdmin) {
        const result = window.prompt(
          'Set as default zoom for all users on this job? (y/n)',
        );
        if (result === null) return;
        if (result?.toLowerCase() === 'y') {
          await client.models.Queue.update({
            id: queueId,
            zoom: newOffset,
          });
          setQueueZoom(newOffset);
          alert(
            'Default zoom updated for all users. Save & Exit for changes to take effect.',
          );
          return;
        }
      }
    }

    if (hasLocalZoom) {
      // Reset personal zoom
      localStorage.removeItem(`qcDefaultZoom-${queueId}`);
      setHasLocalZoom(false);
      setZoomOffset(queueZoom ?? DEFAULT_ZOOM_OFFSET);
    } else {
      // Save personal zoom
      localStorage.setItem(`qcDefaultZoom-${queueId}`, String(newOffset));
      setHasLocalZoom(true);
      setZoomOffset(newOffset);
    }
  }, [
    map,
    hasLocalZoom,
    adminMemberships,
    projectId,
    client,
    queueId,
    queueZoom,
    setQueueZoom,
  ]);

  const handleFalsePositive = useCallback(async () => {
    let fpCatId: string;

    if (existingFpCategory) {
      fpCatId = existingFpCategory.id;
    } else {
      if (!projectId || !annotationSetId) {
        console.error(
          'Cannot create False Positive category: missing projectId or annotationSetId',
        );
        return;
      }
      if (creatingFp) return;
      setCreatingFp(true);
      // Older jobs may lack this category.
      try {
        const fp = await ensureFalsePositiveCategory(client, {
          projectId,
          annotationSetId,
          group,
        });
        fpCatId = fp.id;
        setCategories((prev) =>
          prev.some((c) => c.id === fp.id)
            ? prev
            : [
                ...prev,
                { id: fp.id, name: fp.name, shortcutKey: fp.shortcutKey },
              ],
        );
      } catch (err) {
        console.error('Failed to create False Positive category', err);
        setCreatingFp(false);
        return;
      }
      setCreatingFp(false);
    }

    setReviewedCatId(fpCatId);

    void commitReview(fpCatId, true).catch((err) =>
      console.error('Failed to mark as false positive', err),
    );

    if (next) {
      next();
    } else {
      startWaiting();
    }
  }, [
    existingFpCategory,
    projectId,
    annotationSetId,
    creatingFp,
    client,
    group,
    commitReview,
    next,
    setCategories,
    startWaiting,
  ]);

  const flagQueue = useCallback(async () => {
    const flagged = await client.models.Queue.update({
      id: queueId,
      topUpCheckedCount: -1 - Math.floor(Math.random() * 2 ** 30),
    });
    if (!flagged.data) {
      console.error('Failed to flag queue for top-up', flagged.errors);
    }
  }, [client, queueId]);

  const addAnnotation = useCallback(
    async (x: number, y: number, categoryId: string) => {
      if (!projectId || overlapStatus !== 'ready') return;
      // Flag before the save (cleanup keeps the queue) and after it (redo a check that ran during the save).
      const id = crypto.randomUUID();
      setAdded((prev) => [...prev, { id, x, y, categoryId }]);
      await flagQueue();
      const { data, errors } = await client.models.Annotation.create({
        id,
        projectId,
        setId: annotation.annotationSetId,
        imageId: annotation.imageId,
        categoryId,
        x,
        y,
        source: QC_REVIEW_SOURCE,
        objectId: insidePreviousImage(x, y) ? undefined : id,
        group,
      });
      if (!data) {
        setAdded((prev) => prev.filter((a) => a.id !== id));
        console.error('Failed to add annotation', errors);
        alert('The annotation could not be saved. Please try again.');
        return;
      }
      await flagQueue();
    },
    [
      client,
      projectId,
      group,
      flagQueue,
      annotation.annotationSetId,
      annotation.imageId,
      insidePreviousImage,
      overlapStatus,
      setAdded,
    ],
  );

  const removeAnnotation = useCallback(
    async (row: AddedAnnotation) => {
      const setRemoved = (removed: boolean) =>
        setAdded((prev) =>
          prev.map((a) => (a.id === row.id ? { ...a, removed } : a)),
        );
      setRemoved(true);
      const { data, errors } = await client.models.Annotation.delete({
        id: row.id,
      });
      if (!data) {
        setRemoved(false);
        console.error('Failed to remove annotation', errors);
      }
    },
    [client, setAdded],
  );

  const updateAdded = useCallback(
    async (row: AddedAnnotation, changes: Partial<AddedAnnotation>) => {
      const apply = (values: Partial<AddedAnnotation>) =>
        setAdded((prev) =>
          prev.map((a) => (a.id === row.id ? { ...a, ...values } : a)),
        );
      apply(changes);
      const { data, errors } = await client.models.Annotation.update({
        id: row.id,
        ...(changes.categoryId ? { categoryId: changes.categoryId } : {}),
        ...('obscured' in changes ? { obscured: changes.obscured } : {}),
      });
      if (!data) {
        apply({ categoryId: row.categoryId, obscured: row.obscured });
        console.error('Failed to update annotation', errors);
        return;
      }
      // A new label can change the sample's pool.
      if (changes.categoryId) await flagQueue();
    },
    [client, setAdded, flagQueue],
  );

  useEffect(() => {
    if (!visible) setMenu(null);
  }, [visible]);

  useEffect(() => {
    if (!map || !visible) return;
    const onContextMenu = (e: maplibregl.MapMouseEvent) => {
      const row = shown.find((a) => {
        const p = map.project(px2lngLat(a.x, a.y));
        return Math.hypot(p.x - e.point.x, p.y - e.point.y) <= 8;
      });
      if (!row) return;
      e.preventDefault();
      setMenu({
        x: e.point.x,
        y: e.point.y,
        items: [
          { text: 'Delete', callback: () => void removeAnnotation(row) },
          {
            text: row.obscured ? 'Mark as visible' : 'Mark as obscured',
            callback: () => void updateAdded(row, { obscured: !row.obscured }),
          },
          { text: 'Change Label', callback: () => setRelabelTarget(row) },
        ],
      });
    };
    map.on('contextmenu', onContextMenu);
    return () => {
      map.off('contextmenu', onContextMenu);
    };
  }, [map, visible, shown, px2lngLat, removeAnnotation, updateAdded]);

  const addAt = useCallback(
    (
      point: maplibregl.Point,
      lngLat: maplibregl.LngLat,
      categoryId: string,
    ) => {
      if (!map || !scale || !image) return;
      const onAdded = shown.some((a) => {
        const p = map.project(px2lngLat(a.x, a.y));
        return Math.hypot(p.x - point.x, p.y - point.y) <= 8;
      });
      if (onAdded) return;
      const onExisting = map.queryRenderedFeatures(point, {
        layers: [LAYER_OTHER_ANNOTATIONS],
      });
      if (onExisting.length > 0) return;
      // Prevent duplicate additions on double-click or a double key press.
      if (Date.now() - lastAddRef.current < 300) return;
      const x = Math.round(lngLat.lng / scale);
      const y = Math.round(-lngLat.lat / scale);
      if (x < 0 || y < 0 || x > image.width || y > image.height) return;
      lastAddRef.current = Date.now();
      void addAnnotation(x, y, categoryId);
    },
    [map, scale, image, shown, px2lngLat, addAnnotation],
  );

  useEffect(() => {
    if (!map || !visible || !addMode) return;
    map.getCanvas().style.cursor = 'crosshair';
    map.doubleClickZoom.disable();
    const onClick = (e: maplibregl.MapMouseEvent) => {
      const target = e.originalEvent.target as HTMLElement | null;
      if (target?.closest('.maplibregl-marker')) return;
      addAt(e.point, e.lngLat, addCategoryId);
    };
    const onMove = (e: maplibregl.MapMouseEvent) => {
      pointerRef.current = e.point;
    };
    const onOut = () => {
      pointerRef.current = null;
    };
    map.on('click', onClick);
    map.on('mousemove', onMove);
    map.on('mouseout', onOut);
    return () => {
      map.off('click', onClick);
      map.off('mousemove', onMove);
      map.off('mouseout', onOut);
      pointerRef.current = null;
      map.getCanvas().style.cursor = '';
      map.doubleClickZoom.enable();
    };
  }, [map, visible, addMode, addAt, addCategoryId]);

  // ── Hotkey handling ──
  useEffect(() => {
    if (!visible || relabelTarget) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        (e.target instanceof HTMLElement && e.target.closest('[role="switch"]'))
      )
        return;

      const key = e.key;

      // Arrow left = undo (go back)
      if (key === 'ArrowLeft') {
        e.preventDefault();
        prev?.();
        return;
      }

      // Check if key matches a category shortcutKey. Matching goes through
      // findShortcutMatch because a stored shortcutKey may be a combo
      // ('ctrl+h') or a physical key name ('period'), neither of which can be
      // compared against event.key directly.
      const matchingCategory = findShortcutMatch(
        e,
        categories,
        (c) => c.shortcutKey,
      );
      if (matchingCategory) {
        e.preventDefault();
        if (addMode && matchingCategory.id !== existingFpCategory?.id) {
          // Drop a point of this label at the cursor, like the annotator.
          setAddCategoryId(matchingCategory.id);
          const point = pointerRef.current;
          if (map && point && !e.repeat) {
            addAt(point, map.unproject(point), matchingCategory.id);
          }
          return;
        }
        if (matchingCategory.id === annotation.categoryId) {
          handleApprove(); // Confirmed correct
        } else {
          handleRelabel(matchingCategory.id); // Fix: relabel
        }
        return;
      }

      // "=" and "+" always triggers false positive (never a valid category shortcut)
      if (key === '=' || (key === '+' && !existingFpCategory)) {
        e.preventDefault();
        handleFalsePositive();
        return;
      }

      // Spacebar = approve (reserved, never a category shortcut)
      if (key === ' ') {
        e.preventDefault();
        handleApprove();
        return;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    visible,
    categories,
    annotation.categoryId,
    handleApprove,
    handleRelabel,
    handleFalsePositive,
    existingFpCategory,
    prev,
    addMode,
    setAddCategoryId,
    addAt,
    map,
    relabelTarget,
  ]);

  // ── Render ──

  if (!image || !sourceKey) {
    return (
      <div className='flex h-full w-full items-center justify-center'>
        <div className='text-muted-foreground'>Loading image...</div>
      </div>
    );
  }

  return (
    <div className='flex h-full w-full flex-col'>
      {/* Header bar */}
      <div
        className='flex items-center justify-between py-2'
        style={{
          backgroundColor: '#2b3e50',
          flexShrink: 0,
        }}
      >
        <div className='flex items-center gap-4'>
          <span className='flex items-center gap-2 text-sm'>
            Reviewing:
            <Badge variant='info'>{displayCategory?.name ?? 'Unknown'}</Badge>
          </span>
          {reviewedCatId && (
            <Badge variant='success' style={{ fontSize: '11px' }}>
              Reviewed
            </Badge>
          )}
          <span className='flex items-center gap-2'>
            <Switch
              id={`qc-add-mode-${annotation.id}`}
              checked={addMode}
              onCheckedChange={(checked: boolean) => {
                setAddMode(checked);
                // Space approves; a focused switch would also flip.
                (document.activeElement as HTMLElement | null)?.blur();
              }}
            />
            <Label
              htmlFor={`qc-add-mode-${annotation.id}`}
              className='mb-0 text-sm'
            >
              Add missed animals
            </Label>
          </span>
          {addMode &&
            (overlapStatus === 'error' ? (
              <Badge variant='danger'>
                Could not check image overlaps. Reload to add animals
              </Badge>
            ) : (
              <Badge variant='warning'>
                Adding:{' '}
                {categories.find((c) => c.id === addCategoryId)?.name ??
                  'Unknown'}
                {overlapStatus === 'loading' && ' (loading…)'}
              </Badge>
            ))}
          <span className='text-xs text-muted-foreground opacity-70'>
            Tip: Hold Tab to hide all markers
          </span>
        </div>
        <button
          className='m-0 flex items-center border-0 bg-transparent p-0 text-white'
          onClick={saveDefaultZoom}
        >
          {hasLocalZoom ? <RotateCcw size={20} /> : <SearchCheck size={20} />}
          <span
            className='ms-2 mb-0 hidden md:block'
            style={{ fontSize: '13px' }}
          >
            {hasLocalZoom ? 'Reset zoom' : 'Set as default zoom'}
          </span>
        </button>
      </div>

      {/* Map + side legend */}
      <div className='flex' style={{ flex: 1, overflow: 'hidden' }}>
        {/* Map container */}
        <div style={{ flex: 1, position: 'relative' }}>
          <div
            ref={containerRef}
            style={{
              width: '100%',
              height: '100%',
              background: '#ffffff',
              borderRadius: 10,
              overflow: 'hidden',
              border: '1px solid rgba(255, 255, 255, 0.1)',
            }}
          />
          {waiting && (
            <div
              style={{
                position: 'absolute',
                top: '50%',
                left: '50%',
                transform: 'translate(-50%, -50%)',
                zIndex: 1000,
                backgroundColor: 'rgba(0, 0, 0, 0.7)',
                borderRadius: '12px',
                padding: '20px 32px',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: '12px',
                boxShadow: '0 4px 20px rgba(0, 0, 0, 0.3)',
              }}
            >
              <div
                style={{
                  width: '32px',
                  height: '32px',
                  border: '3px solid rgba(255, 255, 255, 0.2)',
                  borderTopColor: '#fff',
                  borderRadius: '50%',
                  animation: 'spin 1s linear infinite',
                }}
              />
              <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
              <div
                style={{ color: '#fff', fontSize: '14px', textAlign: 'center' }}
              >
                Waiting for new work... ({secondsRemaining}s remaining)
              </div>
            </div>
          )}
          <ContextMenuOverlay menu={menu} onClose={() => setMenu(null)} />
          <ChangeCategoryModal
            show={relabelTarget !== null}
            onClose={() => setRelabelTarget(null)}
            categories={legendCategories}
            currentCategoryId={relabelTarget?.categoryId}
            onSelectCategory={(categoryId: string) => {
              if (relabelTarget)
                void updateAdded(relabelTarget, { categoryId });
            }}
          />
        </div>

        {/* Collapsible side legend */}
        {legendCollapsed ? (
          <div
            className='flex items-center'
            style={{
              padding: '0 4px',
              flexShrink: 0,
              height: '100%',
              marginLeft: '12px',
            }}
          >
            <Button
              variant='secondary'
              size='sm'
              onClick={() => setLegendCollapsed(false)}
              className='flex items-center justify-center'
              style={{
                width: '28px',
                height: '100%',
                borderRadius: '4px',
                padding: 0,
              }}
              title='Expand legend'
            >
              <ChevronLeft size={18} />
            </Button>
          </div>
        ) : (
          <div
            className='flex flex-col'
            style={{
              position: 'relative',
              height: '100%',
              flexShrink: 0,
              marginLeft: '24px',
            }}
          >
            <Button
              variant='secondary'
              size='sm'
              onClick={() => setLegendCollapsed(true)}
              className='flex items-center justify-center'
              style={{
                position: 'absolute',
                left: '-16px',
                top: '50%',
                transform: 'translateY(-50%)',
                zIndex: 10,
                width: '32px',
                height: '32px',
                borderRadius: '50%',
                padding: 0,
              }}
              title='Collapse legend'
            >
              <ChevronRight size={18} />
            </Button>

            <Card
              className='flex h-full flex-col overflow-hidden'
              style={{ width: '280px' }}
            >
              <CardHeader>
                <CardTitle className='mb-2 flex flex-row items-center gap-2'>
                  <span>Legend</span>
                </CardTitle>
                <span
                  className='text-muted-foreground'
                  style={{ fontSize: '14px' }}
                >
                  {addMode
                    ? 'Click, or press a shortcut key with the cursor on the image, to add that label. Right-click a yellow point to edit or delete it'
                    : 'Press a shortcut key to approve or fix'}
                </span>
              </CardHeader>
              <CardContent className='flex flex-col gap-2 overflow-auto'>
                {legendCategories
                  .slice()
                  .sort((a, b) => a.name.localeCompare(b.name))
                  .map((cat) => (
                    <Button
                      variant={
                        cat.id === (addMode ? addCategoryId : displayCategoryId)
                          ? 'info'
                          : 'primary'
                      }
                      key={cat.id}
                      className='flex flex-row items-center justify-between gap-2'
                      onClick={() => {
                        if (addMode) {
                          setAddCategoryId(cat.id);
                        } else if (cat.id === annotation.categoryId) {
                          handleApprove();
                        } else {
                          handleRelabel(cat.id);
                        }
                      }}
                    >
                      <div>{cat.name}</div>
                      <div className='flex items-center'>
                        {cat.shortcutKey &&
                          `(${formatShortcutKey(cat.shortcutKey)})`}
                        {projectId && (
                          <LabelPeek
                            label={{ projectId, name: cat.name }}
                            className='-my-1.5 ms-1 -me-2'
                          />
                        )}
                      </div>
                    </Button>
                  ))}
              </CardContent>
            </Card>
          </div>
        )}
      </div>

      {/* Bottom action bar */}
      <div
        className='mt-2 flex items-center justify-between py-2'
        style={{
          backgroundColor: '#2b3e50',
          flexShrink: 0,
        }}
      >
        <div className='flex items-center gap-2'>
          <Button
            className='flex items-center justify-center gap-1'
            variant='ghost'
            onClick={prev}
            disabled={!prev}
          >
            <Undo2 size={16} />
            <span>Undo</span>
          </Button>
        </div>
        <div className='flex items-center gap-2'>
          <Button
            variant='success'
            style={{ width: 160 }}
            onClick={handleApprove}
          >
            Approve (Space)
          </Button>
          <Button
            variant='warning'
            style={{ width: 200 }}
            onClick={handleFalsePositive}
          >
            {fpLabel}
          </Button>
        </div>
        <div className='flex items-center gap-2'>
          <Button
            variant='primary'
            style={{ width: 160 }}
            onClick={() => navigate('/jobs')}
          >
            Save &amp; Exit
          </Button>
        </div>
      </div>
    </div>
  );
}
