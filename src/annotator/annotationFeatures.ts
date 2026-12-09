import {
  adjectives,
  names,
  uniqueNamesGenerator,
} from 'unique-names-generator';
import { OUTSIDE_SURVEY_AREA } from '../../shared/boundaryStatus';
import { formatInfoTagsForDisplay } from '../infoTags';
import type { ExtendedAnnotationType } from '../schemaTypes';
import { isWithinLocationBounds } from '../utils';

export interface AnnotationBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AnnotationFeatureProperties {
  id: string;
  color: string;
  markerKind: 'primary' | 'secondary' | 'shadow';
  borderColor: string;
  borderWidth: number;
  opacity: number;
  active: boolean;
  obscured: boolean;
  readonly: boolean;
  icon: string;
  statusIcon: string;
}

interface BuildAnnotationFeaturesOptions {
  annotations: ExtendedAnnotationType[];
  readonlyAnnotations?: ExtendedAnnotationType[];
  draggedAnnotationId?: string | null;
  dragPosition?: { x: number; y: number } | null;
  locationBounds?: AnnotationBounds;
  px2lngLat: (x: number, y: number) => [number, number];
  categoryColor: (categoryId: string) => string;
  plainFalseNegatives?: boolean;
}

export function isFalseNegative(annotation: {
  source?: string | null;
}): boolean {
  return String(annotation.source ?? '')
    .toLowerCase()
    .includes('false-negative');
}

export function annotationObjectName(seed: string): string {
  return uniqueNamesGenerator({
    dictionaries: [adjectives, names],
    seed,
    style: 'capital',
    separator: ' ',
  });
}

export function buildAnnotationFeatureProperties(
  annotation: ExtendedAnnotationType,
  categoryColor: (categoryId: string) => string,
  locationBounds?: AnnotationBounds,
  plainFalseNegatives = false,
): AnnotationFeatureProperties {
  const markerKind = annotation.shadow
    ? 'shadow'
    : annotation.objectId && annotation.objectId !== annotation.id
      ? 'secondary'
      : 'primary';
  const identityKey =
    annotation.objectId ?? annotation.proposedObjectId ?? annotation.id;

  return {
    id: annotation.id,
    color: categoryColor(annotation.categoryId),
    markerKind,
    borderColor: markerKind === 'shadow' ? '#ffffff' : 'rgba(0, 0, 0, 0.7)',
    borderWidth: markerKind === 'shadow' ? 2 : 1,
    opacity: markerKind === 'shadow' ? 0.75 : 1,
    active: Boolean(annotation.selected),
    obscured: Boolean(annotation.obscured),
    readonly: locationBounds
      ? !isWithinLocationBounds(annotation, locationBounds)
      : false,
    icon:
      isFalseNegative(annotation) && !plainFalseNegatives
        ? 'fn-marker'
        : markerKind === 'primary'
          ? `identicon-${identityKey}`
          : '',
    statusIcon: annotation.obscured ? 'obscured-marker' : '',
  };
}

export function buildAnnotationFeatureCollection({
  annotations,
  readonlyAnnotations = [],
  draggedAnnotationId,
  dragPosition,
  locationBounds,
  px2lngLat,
  categoryColor,
  plainFalseNegatives,
}: BuildAnnotationFeaturesOptions): GeoJSON.FeatureCollection<
  GeoJSON.Point,
  AnnotationFeatureProperties
> {
  const readonlyFeatures = readonlyAnnotations.map(
    (
      annotation,
    ): GeoJSON.Feature<GeoJSON.Point, AnnotationFeatureProperties> => ({
      type: 'Feature',
      geometry: {
        type: 'Point',
        coordinates: px2lngLat(annotation.x, annotation.y),
      },
      properties: {
        ...buildAnnotationFeatureProperties(
          annotation,
          categoryColor,
          undefined,
          plainFalseNegatives,
        ),
        readonly: true,
      },
    }),
  );
  return {
    type: 'FeatureCollection',
    features: readonlyFeatures.concat(
      annotations.map((annotation) => {
        const override =
          draggedAnnotationId === annotation.id ? dragPosition : null;
        const x = override?.x ?? annotation.x;
        const y = override?.y ?? annotation.y;
        return {
          type: 'Feature',
          geometry: {
            type: 'Point',
            coordinates: px2lngLat(x, y),
          },
          properties: buildAnnotationFeatureProperties(
            annotation,
            categoryColor,
            locationBounds,
            plainFalseNegatives,
          ),
        };
      }),
    ),
  };
}

export function buildAnnotationPopupLines(
  annotation: ExtendedAnnotationType,
  categoryName: (categoryId: string) => string,
  users: ReadonlyArray<{ id: string; name?: string | null }>,
  infoTags?: string[],
  outside?: boolean,
): string[] {
  const userName = (id: string) =>
    users.find((user) => user.id === id)?.name ?? 'Unknown';
  const meta = annotation as ExtendedAnnotationType & {
    originalCategoryId?: string | null;
    correctedBy?: string | null;
    reviewCatId?: string | null;
    reviewedBy?: string | null;
  };
  const lines = [`Label: ${categoryName(annotation.categoryId)}`];
  if (
    meta.originalCategoryId &&
    meta.originalCategoryId !== annotation.categoryId
  ) {
    lines.push(`Original label: ${categoryName(meta.originalCategoryId)}`);
  }
  if (meta.correctedBy) {
    lines.push(`Last manually edited by: ${userName(meta.correctedBy)}`);
  }
  if (meta.reviewCatId || meta.reviewedBy) {
    const annotatorCatId = meta.originalCategoryId || annotation.categoryId;
    const reviewer = meta.reviewedBy ? ` (${userName(meta.reviewedBy)})` : '';
    if (meta.reviewCatId && meta.reviewCatId === annotatorCatId) {
      lines.push(`Review: Approved${reviewer}`);
    } else if (meta.reviewCatId) {
      lines.push(`Review: ${categoryName(meta.reviewCatId)}${reviewer}`);
    } else if (meta.reviewedBy) {
      lines.push(`Reviewed by: ${userName(meta.reviewedBy)}`);
    }
  }
  if (outside) lines.push(OUTSIDE_SURVEY_AREA);
  if (infoTags?.length) {
    lines.push(`Info tags: ${formatInfoTagsForDisplay(infoTags)}`);
  }
  if (isFalseNegative(annotation)) lines.push('False Negative');
  lines.push(
    `Created by: ${annotation.owner ? userName(annotation.owner) : 'Unknown'}`,
  );
  if (annotation.createdAt) lines.push(`Created at: ${annotation.createdAt}`);
  if (!annotation.objectId && annotation.proposedObjectId) {
    lines.push(
      `Proposed Name: ${annotationObjectName(annotation.proposedObjectId)}`,
    );
  } else {
    // Match the identicon's ID fallback.
    lines.push(
      `Name: ${annotationObjectName(annotation.objectId ?? annotation.id)}`,
    );
  }
  return lines;
}
