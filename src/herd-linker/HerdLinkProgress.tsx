import { Progress } from '@/components/ui/progress';
import {
  CSSProperties,
  ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { GlobalContext } from '../Context';
import { canLinkHerds } from '../crossTransect';
import { plural } from '../survey/launchLabel';
import { fetchAllPaginatedResults } from '../utils';
import { herdModels, isOpenJob } from './herdLinkData';
import { completeJob, isOpen } from './linkHerd';

export function HerdLinkProgressBar({
  remaining,
  total,
}: {
  remaining: number;
  total: number;
}) {
  return (
    <div className='flex w-full flex-col'>
      <p className='mb-0'>{plural(remaining, 'herd')} left to check</p>
      <Progress
        value={Math.max(0, total - remaining)}
        max={Math.max(total, 1)}
        animated
        className='w-full'
      />
    </div>
  );
}

type JobProgress = {
  id: string;
  name: string;
  launching: boolean;
  remaining: number;
  total: number;
};

export default function HerdLinkJobsProgress({
  projectId,
  actions,
  onIdle,
  className,
  style,
}: {
  projectId: string;
  actions?: ReactNode;
  onIdle?: () => void;
  className?: string;
  style?: CSSProperties;
}) {
  const { client } = useContext(GlobalContext)!;
  const [jobs, setJobs] = useState<JobProgress[]>([]);
  const onIdleRef = useRef(onIdle);
  onIdleRef.current = onIdle;

  useEffect(() => {
    if (!canLinkHerds()) return;
    const models = herdModels(client);
    let cancelled = false;

    async function load() {
      try {
        const open = (
          await fetchAllPaginatedResults(
            models.HerdLinkJob.herdLinkJobsByProjectId,
            {
              projectId,
              selectionSet: [
                'id',
                'name',
                'status',
                'totalCandidates',
                'createdAt',
              ],
            },
          )
        ).filter(isOpenJob);
        const next = await Promise.all(
          open.map(async (job) => {
            const total = job.totalCandidates ?? 0;
            if (job.status === 'launching') {
              return {
                id: job.id,
                name: job.name,
                launching: true,
                remaining: total,
                total,
              };
            }
            const candidates = await fetchAllPaginatedResults(
              models.HerdLinkCandidate.herdLinkCandidatesByJobId,
              { jobId: job.id, selectionSet: ['status'] },
            );
            const remaining = candidates.filter(isOpen).length;
            if (remaining === 0 && candidates.length >= total) {
              await completeJob(job.id);
            }
            return {
              id: job.id,
              name: job.name,
              launching: false,
              remaining,
              total,
            };
          }),
        );
        if (cancelled) return;
        const busy = next.filter((j) => j.launching || j.remaining > 0);
        setJobs(busy);
        if (busy.length === 0) onIdleRef.current?.();
      } catch (e) {
        if (!cancelled) console.warn('Herd Linker progress load failed', e);
      }
    }

    load();
    const interval = setInterval(load, 10000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [projectId, client]);

  if (jobs.length === 0) return null;
  return (
    <div className={className} style={style}>
      <div className='flex grow flex-col gap-2'>
        {jobs.map((job) => (
          <div key={job.id} className='flex flex-col'>
            <span className='text-sm'>Herd Linker: {job.name}</span>
            {job.launching ? (
              <p className='mb-0'>Launching - please wait</p>
            ) : (
              <HerdLinkProgressBar
                remaining={job.remaining}
                total={job.total}
              />
            )}
          </div>
        ))}
      </div>
      {actions}
    </div>
  );
}
