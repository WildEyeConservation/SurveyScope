import { Progress } from '@/components/ui/progress';
import { Spinner } from '@/components/ui/spinner';
import { useContext, useEffect, useState } from 'react';
import { GlobalContext } from '../Context';

/**
 * Surveys-page progress for an Individual ID job. Unlike the SQS workflows
 * (ProjectProgress reads ApproximateNumberOfMessages), Individual ID is
 * transect-locked: progress = completed transects / total, derived from the
 * IndividualIdJob counter (remainingTransects is ACID-decremented on each
 * completed transect). Polls every 10s so it advances as workers finish.
 */
export default function IndividualIdProgress({
  projectId,
  jobId,
}: {
  projectId: string;
  jobId?: string;
}) {
  const { client } = useContext(GlobalContext)!;
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState<{
    total: number;
    remaining: number;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    let interval: ReturnType<typeof setInterval>;

    async function load() {
      try {
        const { data } = await (
          client.models as any
        ).IndividualIdJob.individualIdJobsByProjectId(
          { projectId },
          {
            selectionSet: [
              'id',
              'status',
              'totalTransects',
              'remainingTransects',
            ],
          },
        );
        const jobs = (data || []).filter(
          (j: { id: string }) => !jobId || j.id === jobId,
        );
        const job =
          jobs.find((j: any) => j.status === 'active') ??
          jobs.find((j: any) => j.status === 'launching') ??
          null;
        if (cancelled) return;
        setStats(
          job
            ? {
                total: job.totalTransects ?? 0,
                remaining: job.remainingTransects ?? 0,
              }
            : null,
        );
      } catch (e) {
        if (!cancelled) console.warn('IndividualIdProgress load failed', e);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    load();
    interval = setInterval(load, 10000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [projectId, jobId, client]);

  if (loading && !stats) return <Spinner />;
  if (!stats || stats.total <= 0) {
    return <p className='mb-0'>ChainLinker job</p>;
  }

  const completed = Math.max(0, stats.total - stats.remaining);
  return (
    <div className='flex w-full flex-col'>
      <p className='mb-0'>
        {completed} / {stats.total} transects completed
      </p>
      <Progress
        value={completed}
        max={stats.total}
        animated
        className='w-full'
      />
    </div>
  );
}
