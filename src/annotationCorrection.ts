import { hasModelField } from './modelFields';

// Frontend changes can precede the master-only backend deployment.
export function canTrackCorrections(): boolean {
  return (
    hasModelField('Annotation', 'originalCategoryId') &&
    hasModelField('Annotation', 'correctedBy') &&
    hasModelField('Annotation', 'correctedAt')
  );
}

export function correctionFields<F extends string>(): F[] {
  return canTrackCorrections()
    ? (['originalCategoryId', 'correctedBy', 'correctedAt'] as F[])
    : [];
}
