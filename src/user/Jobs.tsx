import DataTable from '@/components/DataTable';
import { cellRows, columnsFromHeadings } from '@/components/cellColumns';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Spinner } from '@/components/ui/spinner';
import {
  GetQueueAttributesCommand,
  type GetQueueAttributesCommandInput,
} from '@aws-sdk/client-sqs';
import { Maximize2, Minimize2 } from 'lucide-react';
import { useContext, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { GlobalContext, UserContext } from '../Context';
import PageHeader from '../PageHeader';
import { Schema } from '../amplify/client-schema';
import { canLinkHerds } from '../crossTransect';
import { HerdLinkProgressBar } from '../herd-linker/HerdLinkProgress';
import { herdModels } from '../herd-linker/herdLinkData';
import { completeJob, isOpen } from '../herd-linker/linkHerd';
import IndividualIdProgress from '../individual-id/IndividualIdProgress';
import { hasModelField } from '../modelFields';
import { fetchAllPaginatedResults } from '../utils';
import ProjectProgress from './ProjectProgress';

const STORAGE_KEYS = {
  COMPACT_MODE: 'jobsCompactMode',
  SORT_BY: 'jobsSortBy',
  ORGANIZATION_FILTER: 'jobsOrganizationFilter',
};

type Project = {
  id: string;
  name: string;
  status: string | null;
  organization: {
    id: string;
    name: string;
  };
  annotationSets: {
    id: string;
  }[];
  createdAt: string;
  queues: Schema['Queue']['type'][];
};

type LinkerJob = {
  jobId: string;
  projectId: string;
  projectName: string;
  organizationId: string;
  organizationName: string;
  name: string;
  kind: 'chainLinker' | 'herdLinker';
  hidden: boolean;
  remaining?: number;
  total?: number;
};

export default function Jobs() {
  const {
    myMembershipHook: userProjectMembershipHook,
    getSqsClient,
    cognitoGroups,
  } = useContext(UserContext)!;
  const isSysadmin = cognitoGroups.includes('sysadmin');
  const { client } = useContext(GlobalContext)!;
  const navigate = useNavigate();

  const [displayProjects, setDisplayProjects] = useState<Project[]>([]);
  const [jobsRemaining, setJobsRemaining] = useState<Record<string, string>>(
    {},
  );
  const [individualIdJobs, setIndividualIdJobs] = useState<LinkerJob[]>([]);
  const [herdLinkJobs, setHerdLinkJobs] = useState<LinkerJob[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const hasLoadedRef = useRef(false);
  const [takingJob, setTakingJob] = useState(false);
  const [deletingJob] = useState(false);
  const [scanningProjects, setScanningProjects] = useState<Set<string>>(
    new Set(),
  );
  const [search, setSearch] = useState('');

  // Initialize sortBy from localStorage or use default
  const getInitialSortBy = () => {
    if (typeof window !== 'undefined') {
      const stored = localStorage.getItem(STORAGE_KEYS.SORT_BY);
      if (stored) {
        return stored;
      }
    }
    return 'createdAt';
  };

  // Initialize organizationFilter from localStorage or use default
  const getInitialOrganizationFilter = () => {
    if (typeof window !== 'undefined') {
      const stored = localStorage.getItem(STORAGE_KEYS.ORGANIZATION_FILTER);
      if (stored !== null) {
        return stored;
      }
    }
    return '';
  };

  const [sortBy, setSortBy] = useState(getInitialSortBy);
  const [organizationFilter, setOrganizationFilter] = useState(
    getInitialOrganizationFilter,
  );

  // Initialize compactMode from localStorage or use default
  const getInitialCompactMode = () => {
    if (typeof window !== 'undefined') {
      const stored = localStorage.getItem(STORAGE_KEYS.COMPACT_MODE);
      if (stored !== null) {
        return stored === 'true';
      }
    }
    return false;
  };

  const [compactMode, setCompactMode] = useState(getInitialCompactMode);
  const getIsMobile = () =>
    typeof window !== 'undefined' ? window.innerWidth < 1024 : false;

  const [isMobile, setIsMobile] = useState(getIsMobile);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleResize = () => {
      setIsMobile(getIsMobile());
    };

    handleResize();

    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
    };
  }, []);

  // Persist compactMode to localStorage
  useEffect(() => {
    if (typeof window !== 'undefined') {
      localStorage.setItem(STORAGE_KEYS.COMPACT_MODE, String(compactMode));
    }
  }, [compactMode]);

  // Persist sortBy to localStorage
  useEffect(() => {
    if (typeof window !== 'undefined') {
      localStorage.setItem(STORAGE_KEYS.SORT_BY, sortBy);
    }
  }, [sortBy]);

  // Persist organizationFilter to localStorage
  useEffect(() => {
    if (typeof window !== 'undefined') {
      localStorage.setItem(
        STORAGE_KEYS.ORGANIZATION_FILTER,
        organizationFilter,
      );
    }
  }, [organizationFilter]);

  useEffect(() => {
    let countsInterval: ReturnType<typeof setInterval> | undefined;
    let projectsInterval: ReturnType<typeof setInterval> | undefined;
    let cancelled = false; // cancellation flag
    let validProjects: Project[] = [];
    let activeProjects: Project[] = [];
    const canShow = (project: { status?: string | null }, hidden: boolean) =>
      hidden ? isSysadmin : project.status !== 'launching';

    async function loadProjects(showSpinner: boolean) {
      const memberships = userProjectMembershipHook.data;
      if (!memberships) return;
      showSpinner &&= !hasLoadedRef.current;
      if (showSpinner) setIsLoading(true);

      const projectResults = await Promise.all(
        memberships.map((membership) =>
          client.models.Project.get(
            { id: membership.projectId },
            {
              selectionSet: [
                'id',
                'name',
                'status',
                'organization.id',
                'organization.name',
                'annotationSets.id',
                'createdAt',
                'queues.*',
              ],
            },
          ),
        ),
      );

      if (cancelled) return; // stop if unmounted

      // Team jobs wait for survey preparation to finish.
      activeProjects = projectResults
        .map((result) => (result as { data: Project | null }).data)
        .filter(
          (project): project is Project =>
            project !== null && (project.status !== 'launching' || isSysadmin),
        );

      validProjects = activeProjects.map((project) => ({
        ...project,
        queues: project.queues.filter((queue) =>
          canShow(project, !!queue.hidden),
        ),
      }));

      setDisplayProjects(validProjects);
      hasLoadedRef.current = true;
      if (showSpinner) setIsLoading(false);

      refreshJobs();
    }

    async function getIndividualIdJobs() {
      if (cancelled) return;
      const entries: LinkerJob[] = [];
      await Promise.all(
        activeProjects.map(async (project) => {
          try {
            const { data } = await (
              client.models as any
            ).IndividualIdJob.individualIdJobsByProjectId(
              { projectId: project.id },
              {
                selectionSet: [
                  'id',
                  'name',
                  'status',
                  ...(hasModelField('IndividualIdJob', 'hidden')
                    ? ['hidden']
                    : []),
                ],
              },
            );
            for (const job of data || []) {
              if (job.status === 'active' && canShow(project, !!job.hidden)) {
                entries.push({
                  jobId: job.id,
                  projectId: project.id,
                  projectName: project.name,
                  organizationId: project.organization.id,
                  organizationName: project.organization.name,
                  name: job.name,
                  kind: 'chainLinker',
                  hidden: !!job.hidden,
                });
              }
            }
          } catch (e) {
            console.warn('Failed to load Individual ID jobs', project.id, e);
          }
        }),
      );
      if (cancelled) return;
      setIndividualIdJobs(entries);
    }

    async function getHerdLinkJobs() {
      if (cancelled || !canLinkHerds()) return;
      const models = herdModels(client);
      const entries: LinkerJob[] = [];
      await Promise.all(
        activeProjects.map(async (project) => {
          try {
            const { data } = await models.HerdLinkJob.herdLinkJobsByProjectId(
              { projectId: project.id },
              {
                selectionSet: [
                  'id',
                  'name',
                  'status',
                  'totalCandidates',
                  ...(hasModelField('HerdLinkJob', 'hidden') ? ['hidden'] : []),
                ],
              },
            );
            for (const job of (data || []) as Array<
              (typeof data)[number] & { hidden?: boolean | null }
            >) {
              if (job.status !== 'active') continue;
              if (!canShow(project, !!job.hidden)) continue;
              const candidates = await fetchAllPaginatedResults(
                models.HerdLinkCandidate.herdLinkCandidatesByJobId,
                { jobId: job.id, selectionSet: ['status'] },
              );
              const remaining = candidates.filter(isOpen).length;
              if (
                remaining === 0 &&
                candidates.length >= (job.totalCandidates ?? Infinity)
              ) {
                await completeJob(job.id).catch(console.error);
                continue;
              }
              entries.push({
                jobId: job.id,
                projectId: project.id,
                projectName: project.name,
                organizationId: project.organization.id,
                organizationName: project.organization.name,
                name: job.name,
                kind: 'herdLinker',
                hidden: !!job.hidden,
                remaining,
                total: job.totalCandidates ?? remaining,
              });
            }
          } catch (e) {
            console.warn('Failed to load Herd Linker jobs', project.id, e);
          }
        }),
      );
      if (cancelled) return;
      setHerdLinkJobs(entries);
    }

    async function getJobsRemaining() {
      if (cancelled) return;

      const queueUrls = validProjects.flatMap((project) =>
        project.queues.map((queue) => queue.url || ''),
      );

      const jobsRemaining = (
        await Promise.all(
          queueUrls.map(async (queueUrl) => {
            const params: GetQueueAttributesCommandInput = {
              QueueUrl: queueUrl,
              AttributeNames: ['ApproximateNumberOfMessages'],
            };
            const sqsClient = await getSqsClient();
            const result = await sqsClient.send(
              new GetQueueAttributesCommand(params),
            );
            return {
              [queueUrl]:
                result.Attributes?.ApproximateNumberOfMessages || 'Unknown',
            };
          }),
        )
      ).reduce((acc, curr) => ({ ...acc, ...curr }), {});

      if (cancelled) return;

      setJobsRemaining(jobsRemaining);
    }

    function refreshJobs() {
      // Individual ID jobs do not use SQS, so a failed or slow queue-count
      // request must not block their initial load or subsequent refreshes.
      void getIndividualIdJobs();
      void getHerdLinkJobs();
      void getJobsRemaining().catch((e) =>
        console.warn('Failed to refresh queue counts', e),
      );
    }

    function refreshProjects() {
      loadProjects(false).catch((e) =>
        console.warn('Failed to refresh jobs', e),
      );
    }

    // New jobs normally arrive via the membership nudge that every launch
    // sends, but a nudge can be missed (connection down, or it landed while
    // the project was still `launching`). Re-fetching projects periodically
    // and when the tab becomes visible again means a missed nudge only delays
    // a job instead of hiding it until the memberships next change.
    function handleVisibilityChange() {
      if (document.visibilityState === 'visible') refreshProjects();
    }

    loadProjects(true)
      .catch((e) => {
        console.error('Failed to load jobs', e);
        if (!cancelled) setIsLoading(false);
      })
      .finally(() => {
        if (cancelled) return;
        countsInterval = setInterval(refreshJobs, 10000);
        projectsInterval = setInterval(refreshProjects, 60000);
        document.addEventListener('visibilitychange', handleVisibilityChange);
      });

    return () => {
      cancelled = true;
      clearInterval(countsInterval);
      clearInterval(projectsInterval);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [userProjectMembershipHook.data, isSysadmin]);

  const organizationOptions = Array.from(
    new Map(
      displayProjects.map((project) => [
        project.organization.id,
        project.organization.name,
      ]),
    ).entries(),
  ).map(([id, name]) => ({ id, name }));

  const filteredProjects = displayProjects.filter((project) => {
    const searchLower = search.toLowerCase();
    const matchesOrganization =
      !organizationFilter || project.organization.id === organizationFilter;
    const matchesQueue = project.queues.some((queue) =>
      (queue.tag || '').toLowerCase().includes(searchLower),
    );
    const matchesSearch =
      searchLower === '' ||
      project.name.toLowerCase().includes(searchLower) ||
      project.organization.name.toLowerCase().includes(searchLower) ||
      matchesQueue;

    return matchesOrganization && matchesSearch;
  });

  const sortedProjects = [...filteredProjects].sort((a, b) => {
    if (sortBy === 'createdAt') {
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    }
    if (sortBy === 'createdAt-reverse') {
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    }
    if (sortBy === 'name') {
      return a.name.localeCompare(b.name);
    }
    if (sortBy === 'name-reverse') {
      return b.name.localeCompare(a.name);
    }
    return 0;
  });

  async function handleTakeJob(job: {
    queueId: string;
    projectId: string;
    tag?: string | null;
  }) {
    setTakingJob(true);

    if (job.tag === 'qc-review') {
      navigate(`/surveys/${job.projectId}/qc-review/${job.queueId}`);
      setTakingJob(false);
      return;
    }

    if (job.tag === 'info-tags') {
      navigate(`/surveys/${job.projectId}/info-tags/${job.queueId}`);
      setTakingJob(false);
      return;
    }

    if (job.tag === 'homography') {
      navigate(`/surveys/${job.projectId}/homography/${job.queueId}`);
      setTakingJob(false);
      return;
    }

    const currentMembership = userProjectMembershipHook.data.find(
      (membership) => membership.projectId === job.projectId,
    );

    if (!currentMembership) {
      console.warn(
        `handleTakeJob: no membership found for project ${job.projectId}`,
      );
      setTakingJob(false);
      return;
    }

    userProjectMembershipHook.update({
      id: currentMembership.id,
      queueId: job.queueId,
    });
    navigate(`/surveys/${job.projectId}/annotate`);

    setTakingJob(false);
  }

  // Individual ID is transect-locked, not SQS. The claim lambda atomically
  // assigns one available transect to this user (or re-grants the one they
  // already hold). The harness reads the claimed ids from navigation state.
  async function handleTakeIndividualIdJob(job: {
    jobId: string;
    projectId: string;
  }) {
    setTakingJob(true);
    try {
      const res: any = await (
        client as any
      ).mutations.claimIndividualIdTransect(
        { jobId: job.jobId },
        { retry: false },
      );
      const result =
        typeof res?.data === 'string' ? JSON.parse(res.data) : res?.data;
      if (!result || result.none || !result.transectId) {
        alert(
          result?.message ||
            'No transects are available right now. Please try again later.',
        );
        setTakingJob(false);
        return;
      }
      navigate(`/surveys/${job.projectId}/individual-id`, {
        state: {
          transectRowId: result.transectRowId,
          transectId: result.transectId,
          categoryId: result.categoryId,
          annotationSetId: result.annotationSetId,
          // Doubles as the Workflow Run id when recording pair completions.
          jobId: result.jobId ?? job.jobId,
        },
      });
    } catch (e) {
      console.error('Failed to claim Individual ID transect', e);
      alert('Failed to take job. Please try again.');
    } finally {
      setTakingJob(false);
    }
  }

  const tableData = [
    ...sortedProjects.flatMap((project) =>
      project.queues
        .map((queue) => {
          const numJobsRemaining = Number(jobsRemaining[queue.url || ''] || 0);

          if (
            numJobsRemaining === 0 &&
            !userProjectMembershipHook.data?.find(
              (membership) => membership.projectId === project.id,
            )?.isAdmin
          ) {
            return null;
          }

          const paddingClass = compactMode ? 'p-1' : 'p-2';
          const gapClass = compactMode ? 'gap-1' : 'gap-2';
          const rowGapClass = compactMode ? 'gap-1' : 'gap-4';
          const badgeFontSize = compactMode ? '11px' : '14px';
          const typeFontSize = compactMode ? '12px' : '14px';
          const preparing = !!(
            queue as { pretileManifestS3Key?: string | null }
          ).pretileManifestS3Key;

          return {
            id: queue.id,
            rowData: [
              <div
                className={`flex items-center justify-between ${paddingClass}`}
                key={queue.id}
              >
                <div className={`flex flex-row ${rowGapClass} items-center`}>
                  <div>
                    {compactMode ? (
                      <h6 className='mb-0'>
                        {queue.tag === 'qc-review' ||
                        queue.tag === 'info-tags' ||
                        queue.tag === 'homography'
                          ? queue.name
                          : queue.tag || project.name}
                      </h6>
                    ) : (
                      <h5 className='mb-0'>
                        {queue.tag === 'qc-review' ||
                        queue.tag === 'info-tags' ||
                        queue.tag === 'homography'
                          ? queue.name
                          : queue.tag || project.name}
                      </h5>
                    )}
                    {!compactMode && (
                      <i style={{ fontSize: '14px', display: 'block' }}>
                        {project.organization.name}
                      </i>
                    )}
                    <p
                      style={{
                        fontSize: typeFontSize,
                        display: 'block',
                        marginBottom: '0px',
                      }}
                    >
                      Type:{' '}
                      {queue.tag === 'qc-review'
                        ? 'Review'
                        : queue.tag === 'info-tags'
                          ? 'Info Tags'
                          : queue.tag === 'homography'
                            ? 'Homography'
                            : queue.name}
                    </p>
                  </div>
                  {queue.hidden && (
                    <Badge
                      variant='secondary'
                      style={{ fontSize: badgeFontSize }}
                    >
                      Admin only
                    </Badge>
                  )}
                </div>
                <div
                  className={`flex flex-row ${gapClass} items-center`}
                  style={{ maxWidth: '600px', width: '100%' }}
                >
                  {preparing ? (
                    <div className='flex grow items-center gap-2'>
                      <Spinner animation='border' size='sm' />
                      <span>Preparing images...</span>
                    </div>
                  ) : (
                    <ProjectProgress
                      projectId={project.id}
                      queueId={queue.id}
                      onScanningChange={(isScanning) => {
                        setScanningProjects((prev) => {
                          const next = new Set(prev);
                          isScanning
                            ? next.add(queue.id)
                            : next.delete(queue.id);
                          return next;
                        });
                      }}
                    />
                  )}
                  <Button
                    size={compactMode ? 'sm' : undefined}
                    className='ms-1'
                    variant='primary'
                    disabled={
                      takingJob ||
                      deletingJob ||
                      numJobsRemaining === 0 ||
                      preparing ||
                      scanningProjects.has(queue.id)
                    }
                    onClick={() =>
                      handleTakeJob({
                        queueId: queue.id,
                        projectId: project.id,
                        tag: queue.tag,
                      })
                    }
                    style={{ whiteSpace: 'nowrap' }}
                  >
                    Take Job
                  </Button>
                </div>
              </div>,
            ],
          };
        })
        .filter((item) => item !== null),
    ),
    ...[...individualIdJobs, ...herdLinkJobs]
      .filter((job) => {
        const searchLower = search.toLowerCase();
        const matchesOrganization =
          !organizationFilter || job.organizationId === organizationFilter;
        const matchesSearch =
          searchLower === '' ||
          job.projectName.toLowerCase().includes(searchLower) ||
          job.organizationName.toLowerCase().includes(searchLower) ||
          job.name.toLowerCase().includes(searchLower) ||
          (job.kind === 'herdLinker'
            ? 'herd linker'
            : 'individual id'
          ).includes(searchLower);
        return matchesOrganization && matchesSearch;
      })
      .map((job) => {
        const paddingClass = compactMode ? 'p-1' : 'p-2';
        const gapClass = compactMode ? 'gap-1' : 'gap-2';
        const rowGapClass = compactMode ? 'gap-1' : 'gap-4';
        const typeFontSize = compactMode ? '12px' : '14px';

        return {
          id: job.jobId,
          rowData: [
            <div
              className={`flex items-center justify-between ${paddingClass}`}
              key={job.jobId}
            >
              <div className={`flex flex-row ${rowGapClass} items-center`}>
                <div>
                  {compactMode ? (
                    <h6 className='mb-0'>{job.name}</h6>
                  ) : (
                    <h5 className='mb-0'>{job.name}</h5>
                  )}
                  {!compactMode && (
                    <i style={{ fontSize: '14px', display: 'block' }}>
                      {job.organizationName}
                    </i>
                  )}
                  <p
                    style={{
                      fontSize: typeFontSize,
                      display: 'block',
                      marginBottom: '0px',
                    }}
                  >
                    Type:{' '}
                    {job.kind === 'herdLinker' ? 'Herd Linker' : 'ChainLinker'}
                  </p>
                </div>
                {job.hidden && (
                  <Badge
                    variant='secondary'
                    style={{ fontSize: compactMode ? '11px' : '14px' }}
                  >
                    Admin only
                  </Badge>
                )}
              </div>
              <div
                className={`flex flex-row ${gapClass} items-center`}
                style={{ maxWidth: '600px', width: '100%' }}
              >
                <div className='grow'>
                  {job.kind === 'herdLinker' ? (
                    <HerdLinkProgressBar
                      remaining={job.remaining ?? 0}
                      total={job.total ?? job.remaining ?? 0}
                    />
                  ) : (
                    <IndividualIdProgress
                      projectId={job.projectId}
                      jobId={job.jobId}
                    />
                  )}
                </div>
                <Button
                  size={compactMode ? 'sm' : undefined}
                  className='ms-1'
                  variant='primary'
                  disabled={takingJob}
                  onClick={() =>
                    job.kind === 'herdLinker'
                      ? navigate(
                          `/surveys/${job.projectId}/herd-linker/${job.jobId}`,
                        )
                      : handleTakeIndividualIdJob({
                          jobId: job.jobId,
                          projectId: job.projectId,
                        })
                  }
                  style={{ whiteSpace: 'nowrap' }}
                >
                  Take Job
                </Button>
              </div>
            </div>,
          ],
        };
      }),
  ];

  return (
    <div
      style={{
        width: '100%',
        maxWidth: '1555px',
        marginTop: '16px',
        paddingBottom: '16px',
        alignSelf: 'flex-start',
      }}
    >
      <Card>
        <PageHeader title='Jobs Available'>
          <Input
            className='w-full'
            type='text'
            style={{
              minWidth: 0,
              width: '100%',
              maxWidth: isMobile ? '100%' : '250px',
            }}
            placeholder='Search'
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <NativeSelect
            className='w-full'
            value={organizationFilter}
            onChange={(e) => setOrganizationFilter(e.target.value)}
            style={{
              minWidth: 0,
              width: '100%',
              maxWidth: isMobile ? '100%' : '250px',
            }}
          >
            <option value=''>All organisations</option>
            {organizationOptions.map((org) => (
              <option key={org.id} value={org.id}>
                {org.name}
              </option>
            ))}
          </NativeSelect>
          <NativeSelect
            className='w-full'
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value)}
            style={{
              minWidth: 0,
              width: '100%',
              maxWidth: isMobile ? '100%' : '250px',
            }}
          >
            <option value='createdAt'>Created (newest first)</option>
            <option value='createdAt-reverse'>Created (oldest first)</option>
            <option value='name'>Name (A-Z)</option>
            <option value='name-reverse'>Name (Z-A)</option>
          </NativeSelect>
          {!isMobile && (
            <Button
              variant='info'
              size='icon'
              className='flex-none'
              onClick={() => setCompactMode(!compactMode)}
              title={compactMode ? 'Expand view' : 'Compact view'}
            >
              {compactMode ? <Maximize2 size={16} /> : <Minimize2 size={16} />}
            </Button>
          )}
        </PageHeader>
        <CardContent className='overflow-x-auto'>
          {isLoading ? (
            <Spinner />
          ) : (
            <DataTable
              storageKey='jobs'
              columns={columnsFromHeadings(
                Array.from(
                  { length: tableData[0]?.rowData.length ?? 1 },
                  () => ({ content: '' }),
                ),
              )}
              data={cellRows(tableData)}
              getRowId={(row) => row.id}
              pageSize={5}
              hideHeader
              emptyMessage='No jobs available'
            />
          )}
        </CardContent>
      </Card>
    </div>
  );
}
