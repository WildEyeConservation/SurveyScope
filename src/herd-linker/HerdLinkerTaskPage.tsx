import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useContext, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { GlobalContext, ProjectContext, UserContext } from '../Context';
import { fetchAllPaginatedResults } from '../utils';
import {
  herdModels,
  loadJobCandidates,
  type CandidateRecord,
} from './herdLinkData';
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

  return (
    <div
      className='flex h-full w-full flex-col gap-2 px-3'
      style={{ minHeight: 0, paddingTop: 12, paddingBottom: 12 }}
    >
      <div className='flex items-center gap-2'>
        <span className='font-semibold'>{job.categoryName}</span>
        <span className='text-sm text-muted-foreground'>
          · herd {done + 1} of {candidates.length}
        </span>
        <span className='ms-auto text-sm text-muted-foreground'>
          Herd animals are outlined
        </span>
        <Button
          size='sm'
          className='h-[31px]'
          disabled={saving}
          onClick={saveAndExit}
        >
          Save & Exit
        </Button>
      </div>
      <div className='flex min-h-0 flex-1 gap-2'>
        <TransectPane
          key={`${current.id}-earlier`}
          projectId={project.id}
          annotationSetId={job.annotationSetId}
          transectId={current.earlierTransectId}
          startImageId={current.earlierImageId}
          herdAnnotationIds={current.earlierAnnotationIds}
          title={`First sighting ${time(times.earlier)}`}
          badge='seen first'
          categoryName={job.categoryName}
          categoryColors={colors}
          cameraNames={cameraNames}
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
        />
      </div>
      <div className='flex items-center gap-2'>
        <Button
          variant='outline-light'
          disabled={saving || interrupted}
          title={
            interrupted
              ? 'Linking these herds was started; finish it with Link herds'
              : undefined
          }
          onClick={() => decide(false)}
        >
          Not the same herd
        </Button>
        {error && <span className='text-sm text-danger'>{error}</span>}
        <span className='ms-auto text-sm text-muted-foreground'>
          The first sighting stays the main herd
        </span>
        <Button
          variant='primary'
          disabled={saving}
          onClick={() => decide(true)}
        >
          {saving ? <Spinner size='sm' /> : 'Link herds'}
        </Button>
      </div>
    </div>
  );
}
