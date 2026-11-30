import { hasModelField } from './modelFields';

// Frontend changes can precede the master-only backend deployment.
export function canLinkHerds(): boolean {
  return (
    hasModelField('Annotation', 'crossTransect') &&
    hasModelField('HerdLinkCandidate', 'id')
  );
}

export function crossTransectFields<F extends string>(): F[] {
  return hasModelField('Annotation', 'crossTransect')
    ? ['crossTransect' as F]
    : [];
}
