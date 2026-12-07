import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Spinner } from '@/components/ui/spinner';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { findHerdCandidates } from '../../shared/herdLinking';
import { Schema } from '../amplify/client-schema';
import { GlobalContext, UserContext } from '../Context';
import { canLinkHerds } from '../crossTransect';
import {
  blockedBy,
  launchHerdLinkJob,
  loadDecisions,
  loadHerdLinkInputs,
  type HerdLinkInputs,
} from '../herd-linker/herdLinkData';
import { logAdminAction } from '../utils/adminActionLogger';
import { plural, useLaunchLabel } from './launchLabel';
import { Banner, LaunchSummary } from './launchParts';

type LaunchHandler = {
  execute: (
    onProgress: (msg: string) => void,
    onLaunchConfirmed: () => void,
  ) => Promise<void>;
};

export default function HerdLinker({
  project,
  annotationSet,
  launching,
  setLaunchDisabled,
  setHerdLinkerLaunchHandler,
  hidden = false,
}: {
  project: Schema['Project']['type'];
  annotationSet: Schema['AnnotationSet']['type'];
  launching: boolean;
  hidden?: boolean;
  setLaunchDisabled: React.Dispatch<React.SetStateAction<boolean>>;
  setHerdLinkerLaunchHandler: React.Dispatch<
    React.SetStateAction<LaunchHandler | null>
  >;
}) {
  const { client } = useContext(GlobalContext)!;
  const { user } = useContext(UserContext)!;
  const available = canLinkHerds();
  const [inputs, setInputs] = useState<HerdLinkInputs | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [categoryId, setCategoryId] = useState('');

  useEffect(() => {
    if (!available) return;
    let mounted = true;
    loadHerdLinkInputs(client, project.id, annotationSet.id)
      .then((result) => mounted && setInputs(result))
      .catch((error) => {
        console.error('Failed to load Herd Linker data', error);
        if (mounted) setLoadError(true);
      });
    return () => {
      mounted = false;
    };
  }, [available, client, project.id, annotationSet.id]);

  const categories = useMemo(() => {
    if (!inputs) return [];
    const used = new Set(inputs.annotations.map((a) => a.categoryId));
    return inputs.categories.filter((c) => used.has(c.id));
  }, [inputs]);
  const category = categories.find((c) => c.id === categoryId);

  const result = useMemo(() => {
    if (!inputs || !category || inputs.activeCategoryIds.has(category.id))
      return null;
    const { sightings, candidates } = findHerdCandidates({
      images: inputs.images,
      cameras: inputs.cameras,
      annotations: inputs.annotations,
      categoryId: category.id,
      excludedImageIds: inputs.excludedImageIds,
      stratumOf: inputs.stratumOf,
      isBlocked: blockedBy(inputs.existing),
    });
    return {
      candidates,
      transects: new Set(sightings.map((s) => s.transectId)).size,
    };
  }, [inputs, category]);

  const count = result?.candidates.length ?? 0;
  useLaunchLabel(
    count ? `Launch ${plural(count, 'herd')}` : null,
    !available
      ? 'Herd Linker is not available on this deployment yet'
      : result && count === 0
        ? 'There are no herds to link for this label'
        : undefined,
  );

  useEffect(() => {
    setLaunchDisabled(!available || !result || count === 0 || launching);
  }, [available, result, count, launching, setLaunchDisabled]);

  const latest = useRef({ result, category });
  latest.current = { result, category };

  useEffect(() => {
    setHerdLinkerLaunchHandler({
      execute: async (onProgress, onLaunchConfirmed) => {
        const { result, category } = latest.current;
        if (!result || !category || result.candidates.length === 0) return;
        const decisions = await loadDecisions(
          client,
          project.id,
          annotationSet.id,
        );
        if (decisions.activeCategoryIds.has(category.id)) {
          throw new Error(
            `A Herd Linker job for ${category.name} was just launched. Reopen this dialog to see it.`,
          );
        }
        const isBlocked = blockedBy(decisions.existing);
        const candidates = result.candidates.filter(
          (c) => !isBlocked(c.earlier, c.later),
        );
        if (candidates.length === 0) {
          throw new Error(
            `These ${category.name} herds were already checked. Reopen this dialog to refresh.`,
          );
        }
        onLaunchConfirmed();
        onProgress('Launching Herd Linker...');
        await launchHerdLinkJob(
          client,
          {
            projectId: project.id,
            organizationId: project.organizationId,
            annotationSetId: annotationSet.id,
            categoryId: category.id,
            name: category.name,
            candidates,
            hidden,
          },
          onProgress,
        );
        await logAdminAction(
          client,
          user.userId,
          `Launched ${hidden ? 'admin-only ' : ''}Herd Linker for label "${category.name}" in annotation set "${annotationSet.name}"`,
          project.id,
          project.organizationId,
        ).catch(console.error);
      },
    });
    return () => setHerdLinkerLaunchHandler(null);
  }, [
    client,
    project.id,
    project.organizationId,
    annotationSet.id,
    annotationSet.name,
    hidden,
    user.userId,
    setHerdLinkerLaunchHandler,
  ]);

  if (!available) {
    return (
      <div className='p-4'>
        <Banner tone='info'>
          Herd Linker becomes available once this version is deployed.
        </Banner>
      </div>
    );
  }

  return (
    <div className='flex flex-col gap-4 p-4'>
      {loadError ? (
        <Banner tone='danger'>Could not load this annotation set.</Banner>
      ) : !inputs ? (
        <div className='flex items-center gap-2 text-sm text-muted-foreground'>
          <Spinner size='sm' /> Loading annotations and images...
        </div>
      ) : categories.length === 0 ? (
        <Banner tone='warning'>
          This annotation set has no annotations to link yet.
        </Banner>
      ) : (
        <>
          <div>
            <Label htmlFor='herd-category' className='mb-1'>
              Label to link across transects
            </Label>
            <NativeSelect
              id='herd-category'
              value={categoryId}
              onChange={(e) => setCategoryId(e.target.value)}
              disabled={launching}
            >
              <option value=''>Select a label...</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </NativeSelect>
          </div>
          {category && inputs.activeCategoryIds.has(category.id) && (
            <Banner tone='info'>
              A Herd Linker job for {category.name} is still open. Finish it
              before launching another.
            </Banner>
          )}
          {category &&
            result &&
            (count === 0 ? (
              <Banner tone='info'>
                No {category.name} herds could have moved between transects.
              </Banner>
            ) : (
              <LaunchSummary value={count.toLocaleString()}>
                {count === 1 ? 'possible herd' : 'possible herds'} to link
                across transects
                <br />
                {category.name} seen on {plural(result.transects, 'transect')}
              </LaunchSummary>
            ))}
        </>
      )}
    </div>
  );
}
