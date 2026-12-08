import { useMemo } from 'react';
import { useUsers } from './apiInterface';
import { extractUserIdFromOwner } from './sightingQueries';

export function useOwnerName() {
  const { users } = useUsers();
  return useMemo(() => {
    const byId = new Map<string, string>();
    for (const u of users) byId.set(u.id, u.name || u.email || u.id);
    // Owners are sub::username; listUsers ids can match either part.
    return (owner: string) =>
      owner
        .split('::')
        .map((part) => byId.get(part))
        .find(Boolean) ??
      extractUserIdFromOwner(owner) ??
      owner;
  }, [users]);
}
