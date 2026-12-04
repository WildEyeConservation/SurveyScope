import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useQueryClient } from '@tanstack/react-query';
import {
  ChevronDown,
  ChevronUp,
  HelpCircle,
  Map as MapIcon,
} from 'lucide-react';
import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useHotkeys } from 'react-hotkeys-hook';
import { useNavigate, useParams } from 'react-router-dom';
import { GlobalContext, ProjectContext, UserContext } from '../Context';
import { ProgressBar } from '../individual-id/components/ProgressBar';
import type { PairCompletionState } from '../individual-id/types';
import type { Lane } from '../individual-id/utils/lanes';
import type { ImageType } from '../schemaTypes';
import { fetchAllPaginatedResults } from '../utils';
import { HelpModal } from './HelpModal';
import {
  herdModels,
  loadJobCandidates,
  type CandidateRecord,
} from './herdLinkData';
import { HerdMinimap, type MinimapTrack } from './HerdMinimap';
import {
  CandidateTakenError,
  claimCandidate,
  completeJobIfDone,
  isOpen,
  linkCandidate,
  nextOpenCandidate,
  rejectCandidate,
  releaseCandidate,
} from './linkHerd';
import { TransectPane } from './TransectPane';

type JobInfo = {
  annotationSetId: string;
  categoryId: string;
  categoryName: string;
};

const TAKEN_MESSAGES = {
  taken: 'Someone else is checking or has already decided this herd.',
  superseded:
    'The later sighting was already linked to another herd, so this pair was skipped.',
  interrupted: 'Linking these herds was started; finish it with Link herds.',
  busy: 'Someone else is saving a link right now. Try again in a moment.',
};

const MINIMAP_KEY = 'herdLinker.minimapOpen';
const TRACK_COLORS = { earlier: '#2563eb', later: '#dc2626' };
type Side = keyof typeof TRACK_COLORS;

function formatGap(seconds: number) {
  const minutes = Math.round(seconds / 60);
  return minutes < 1 ? 'under a minute later' : `${minutes} min later`;
}

export default function HerdLinkerTaskPage() {
  const { jobId } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { client } = useContext(GlobalContext)!;
  const { user } = useContext(UserContext)!;
  const { project } = useContext(ProjectContext)!;
  const [job, setJob] = useState<JobInfo | null>(null);
  const [candidates, setCandidates] = useState<CandidateRecord[] | null>(null);
  const [current, setCurrent] = useState<CandidateRecord | null>(null);
  const [times, setTimes] = useState<{ earlier?: number; later?: number }>({});
  const [colors, setColors] = useState<Record<string, string>>({});
  const [cameraNames, setCameraNames] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [helpOpen, setHelpOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [markersHidden, setMarkersHidden] = useState(false);
  const [minimapOpen, setMinimapOpen] = useState(() => {
    try {
      return localStorage.getItem(MINIMAP_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [paneImages, setPaneImages] = useState<
    Partial<Record<Side, { images: ImageType[]; imageId: string }>>
  >({});
  const onEarlierImage = useCallback(
    (images: ImageType[], imageId: string) =>
      setPaneImages((p) => ({ ...p, earlier: { images, imageId } })),
    [],
  );
  const onLaterImage = useCallback(
    (images: ImageType[], imageId: string) =>
      setPaneImages((p) => ({ ...p, later: { images, imageId } })),
    [],
  );
  const tracks = useMemo<MinimapTrack[]>(
    () =>
      (['earlier', 'later'] as const).flatMap((side) => {
        const pane = paneImages[side];
        return pane
          ? [
              {
                label: side === 'earlier' ? 'First sighting' : 'Later sighting',
                color: TRACK_COLORS[side],
                images: pane.images,
                currentId: pane.imageId,
              },
            ]
          : [];
      }),
    [paneImages],
  );
  const currentId = current?.id;
  useEffect(() => setPaneImages({}), [currentId]);
  const toggleMinimap = () =>
    setMinimapOpen((open) => {
      try {
        localStorage.setItem(MINIMAP_KEY, open ? '0' : '1');
      } catch {
        // Storage may be unavailable.
      }
      return !open;
    });

  useHotkeys(
    'Tab',
    (e) => setMarkersHidden(e.type === 'keydown'),
    { enabled: !helpOpen, keydown: true, keyup: true, preventDefault: true },
    [],
  );
  useEffect(() => {
    const reset = () => setMarkersHidden(false);
    window.addEventListener('blur', reset);
    return () => window.removeEventListener('blur', reset);
  }, []);

  useEffect(() => {
    if (!jobId) return;
    let cancelled = false;
    (async () => {
      const { data } = await herdModels(client).HerdLinkJob.get({ id: jobId });
      if (cancelled) return;
      if (!data) {
        setError('This job no longer exists.');
        return;
      }
      if (data.status === 'cancelled') {
        setError('This job was cancelled.');
        return;
      }
      const [categories, cameras] = await Promise.all([
        fetchAllPaginatedResults(client.models.Category.categoriesByProjectId, {
          projectId: project.id,
          selectionSet: ['id', 'name', 'color'] as const,
        }),
        fetchAllPaginatedResults(client.models.Camera.camerasByProjectId, {
          projectId: project.id,
          selectionSet: ['id', 'name'] as const,
        }),
      ]);
      if (cancelled) return;
      setColors(
        Object.fromEntries(
          categories.filter((c) => c.color).map((c) => [c.id, c.color!]),
        ),
      );
      setCameraNames(Object.fromEntries(cameras.map((c) => [c.id, c.name])));
      setJob({
        annotationSetId: data.annotationSetId,
        categoryId: data.categoryId,
        categoryName:
          categories.find((c) => c.id === data.categoryId)?.name ?? 'animals',
      });
    })().catch((e) => {
      console.error('Failed to load the Herd Linker job', e);
      setError('Could not load this job.');
    });
    return () => {
      cancelled = true;
    };
  }, [client, jobId, project.id]);

  const advance = useCallback(async () => {
    if (!jobId) return;
    const models = herdModels(client);
    const [rows, { data: jobRow }] = await Promise.all([
      loadJobCandidates(client, jobId),
      models.HerdLinkJob.get({ id: jobId }),
    ]);
    // The job index can lag behind decisions just made.
    const closed = new Set<string>();
    let open = rows.filter(isOpen);
    let next: CandidateRecord | null = null;
    while (!next) {
      const candidate = nextOpenCandidate(open, user.userId);
      if (!candidate) break;
      const claim = await claimCandidate(client, candidate, user.userId);
      if (claim === 'claimed') {
        const { data } = await models.HerdLinkCandidate.get({
          id: candidate.id,
        });
        next = data ?? candidate;
      } else {
        if (claim === 'closed') closed.add(candidate.id);
        open = open.filter((c) => c.id !== candidate.id);
      }
    }
    if (!next) {
      for (const row of open) {
        const { data } = await models.HerdLinkCandidate.get({ id: row.id });
        if (data && !isOpen(data)) closed.add(row.id);
      }
    }
    const settled = rows.map((c) =>
      closed.has(c.id) ? { ...c, status: 'decided' } : c,
    );
    if (typeof jobRow?.totalCandidates === 'number') {
      await completeJobIfDone(jobId, settled, jobRow.totalCandidates);
    }
    setCandidates(settled);
    setCurrent(next);
  }, [client, jobId, user.userId]);

  useEffect(() => {
    advance().catch((e) => {
      console.error('Failed to load herds to link', e);
      setError('Could not load the herds to link.');
    });
  }, [advance]);

  useEffect(() => {
    setTimes({});
    if (!current) return;
    let cancelled = false;
    Promise.all(
      [current.earlierImageId, current.laterImageId].map((id) =>
        client.models.Image.get({ id }, { selectionSet: ['id', 'timestamp'] }),
      ),
    ).then(([earlier, later]) => {
      if (!cancelled)
        setTimes({
          earlier: earlier.data?.timestamp ?? undefined,
          later: later.data?.timestamp ?? undefined,
        });
    });
    return () => {
      cancelled = true;
    };
  }, [client, current]);

  async function decide(link: boolean) {
    if (!current || !jobId) return;
    setSaving(true);
    setError('');
    try {
      if (link) {
        await linkCandidate(
          client,
          current,
          user.userId,
          project.organizationId,
        );
        queryClient.invalidateQueries({
          queryKey: ['densitymap', 'annotations', current.annotationSetId],
        });
      } else {
        await rejectCandidate(client, current, user.userId);
      }
      await advance();
    } catch (e) {
      if (e instanceof CandidateTakenError) {
        setError(TAKEN_MESSAGES[e.reason]);
        await advance().catch(console.error);
      } else {
        console.error('Failed to save the herd decision', e);
        setError('Could not save. Try again.');
      }
    }
    setSaving(false);
  }

  async function saveAndExit() {
    if (current?.status === 'pending') {
      await releaseCandidate(current, user.userId).catch(console.error);
    }
    navigate('/jobs');
  }

  if (error && (!job || !candidates)) {
    return <div className='p-6'>{error}</div>;
  }
  if (!job || !candidates) {
    return (
      <div className='flex w-full items-center justify-center p-6'>
        <Spinner />
      </div>
    );
  }
  if (!current) {
    return (
      <div className='flex w-full flex-col items-center gap-3 p-6'>
        {error && <p className='mb-0 text-danger'>{error}</p>}
        <p className='mb-0'>
          {candidates.some(isOpen)
            ? 'The remaining herds are being checked by someone else.'
            : 'Every herd in this job has been checked.'}
        </p>
        <Button variant='primary' onClick={() => navigate('/jobs')}>
          Back to jobs
        </Button>
      </div>
    );
  }

  const done = candidates.filter((c) => !isOpen(c)).length;
  const interrupted = current.status === 'linking';
  const gap =
    times.earlier !== undefined && times.later !== undefined
      ? formatGap(times.later - times.earlier)
      : undefined;
  const time = (seconds?: number) =>
    seconds !== undefined ? new Date(seconds * 1000).toLocaleTimeString() : '';
  const progress: PairCompletionState[] = candidates.map((c) =>
    isOpen(c)
      ? { status: 'incomplete', remaining: 1, total: 1 }
      : { status: 'complete', remaining: 0, total: 1 },
  );
  const lanes: Lane[] = [
    {
      key: 'herds',
      kind: 'camera',
      label: job.categoryName,
      entries: candidates.map((_, i) => i),
      timestamps: candidates.map(() => 0),
    },
  ];

  return (
    <div className='flex h-full w-full flex-col py-4' style={{ minHeight: 0 }}>
      <div className='flex min-h-0 flex-1 flex-col gap-2'>
        <div className='relative flex min-h-0 w-full flex-1 flex-row gap-2'>
          <TransectPane
            key={`${current.id}-earlier`}
            projectId={project.id}
            annotationSetId={job.annotationSetId}
            transectId={current.earlierTransectId}
            startImageId={current.earlierImageId}
            herdAnnotationIds={current.earlierAnnotationIds}
            title={`First sighting ${time(times.earlier)}`}
            categoryName={job.categoryName}
            categoryColors={colors}
            cameraNames={cameraNames}
            markersHidden={markersHidden}
            onImageChange={onEarlierImage}
          />
          <TransectPane
            key={`${current.id}-later`}
            projectId={project.id}
            annotationSetId={job.annotationSetId}
            transectId={current.laterTransectId}
            startImageId={current.laterImageId}
            herdAnnotationIds={current.laterAnnotationIds}
            title={`Later sighting ${time(times.later)}`}
            badge={gap}
            categoryName={job.categoryName}
            categoryColors={colors}
            cameraNames={cameraNames}
            markersHidden={markersHidden}
            onImageChange={onLaterImage}
          />
          {minimapOpen && tracks.length === 2 && (
            <div
              className='absolute left-0 z-20'
              style={{
                bottom: 49,
                width: 'max(280px, calc((100% - 8px) / 4))',
                height: 'max(240px, 55%)',
              }}
            >
              <HerdMinimap
                tracks={tracks}
                fitKey={current.id}
                onClose={toggleMinimap}
              />
            </div>
          )}
        </div>
        <div
          className='flex flex-row items-center justify-between gap-2 px-4 py-4'
          style={{ background: '#4E5D6C', color: '#f8f9fa', fontSize: 12 }}
        >
          <div className='flex min-w-0 flex-row items-center gap-2'>
            <span
              className='flex'
              style={{
                borderRight: '1px solid rgba(255, 255, 255, 0.25)',
                paddingRight: 8,
                marginRight: 4,
              }}
            >
              <Button
                size='icon-sm'
                variant='info'
                onClick={() => {
                  setMarkersHidden(false);
                  setHelpOpen(true);
                }}
                title='How Herd Linker works'
                aria-label='How Herd Linker works'
              >
                <HelpCircle size={16} />
              </Button>
            </span>
            <Button
              size='icon-sm'
              variant='outline-light'
              onClick={() => setCollapsed((c) => !c)}
              title={collapsed ? 'Expand' : 'Collapse'}
              aria-label={collapsed ? 'Expand' : 'Collapse'}
            >
              {collapsed ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
            </Button>
            {!collapsed && (
              <span className='text-sm font-medium'>
                {job.categoryName} · herd {done + 1} of {candidates.length}
              </span>
            )}
            <Button
              size='icon-sm'
              variant={minimapOpen ? 'light' : 'outline-light'}
              onClick={toggleMinimap}
              title={
                minimapOpen ? 'Hide the map' : 'Show where these images are'
              }
              aria-label='Show where these images are'
              aria-pressed={minimapOpen}
            >
              <MapIcon size={16} />
            </Button>
            {error && <span className='text-sm text-danger'>{error}</span>}
          </div>
          <div className='flex flex-row items-center gap-2'>
            <Button
              size='sm'
              variant='outline-light'
              className='h-[31px]'
              disabled={saving || interrupted}
              title={
                interrupted
                  ? 'Linking these herds was started; finish it with Link herds'
                  : 'These are different herds'
              }
              onClick={() => decide(false)}
            >
              Not the same herd
            </Button>
            <Button
              size='sm'
              variant='success'
              className='h-[31px]'
              disabled={saving}
              title='The first sighting stays the main herd'
              onClick={() => decide(true)}
            >
              {saving ? <Spinner size='sm' /> : 'Link herds'}
            </Button>
            <Button
              size='sm'
              className='h-[31px]'
              disabled={saving}
              onClick={saveAndExit}
            >
              Save & Exit
            </Button>
          </div>
        </div>
      </div>
      {!collapsed && (
        <ProgressBar
          states={progress}
          lanes={lanes}
          activeIndex={candidates.findIndex((c) => c.id === current.id)}
          activeLane={0}
          itemLabel='Herd'
          describeIncomplete={() => 'not checked yet'}
        />
      )}
      <HelpModal show={helpOpen} onHide={() => setHelpOpen(false)} />
    </div>
  );
}
