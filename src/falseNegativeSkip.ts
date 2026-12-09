import { isPointInBox, type Box } from '../shared/locationGeometry';

// Unlike species labelling, false negative finds count too.
export function falseNegativeTileHasAnnotations(
  annotations: readonly { x: number; y: number }[],
  tile: Box,
): boolean {
  return annotations.some((annotation) =>
    isPointInBox(annotation.x, annotation.y, tile),
  );
}
