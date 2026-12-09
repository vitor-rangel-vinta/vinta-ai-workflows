/**
 * **Start run**, for the plan review page and the editor (§10).
 *
 * The `ui` launches the run as a background job with the flags it was started
 * with (§4), exactly as `vinta-ai-maestro run` would, and answers once the job
 * reports the run under way; the page then moves to that run's monitor. The
 * button asks once before it does, because a run is hours of agents working
 * and one stray click beside Approve or Save should not start one.
 *
 * **The wait is the lanes being built**, and the button says so with the
 * seconds it has waited. The job checks the environment, cuts the plan branch
 * and provisions a worktree per lane before the run exists for the monitor to
 * show, and a refusal there (`environment`, `provision`) is only reported to a
 * request still waiting for it. A bare "Starting the run…" for fifteen seconds
 * read as a page that had stopped.
 *
 * **The confirm step sets when the coordinator decides.** An agent's question
 * waits this long for a person before the run coordinator is woken to decide
 * it (`--decide-after`). "The ui's setting" sends nothing, so the job takes the
 * `ui` command's flag, or the default of 30 minutes.
 */
import { PlayIcon } from 'lucide-react'
import { useEffect, useState, type ReactElement } from 'react'
import { Button } from 'vinta-design-system/ui/button'
import { NativeSelect, NativeSelectOption } from 'vinta-design-system/ui/native-select'
import { WorkflowRefused, type WorkflowClient } from './editor-client.ts'

/** `POST /api/runs`'s refusal codes, in the operator's words. */
const REFUSALS: Readonly<Record<string, string>> = {
  runs_unsupported: 'This maestro cannot start runs. Start one with `vinta-ai-maestro run`.',
  unknown_workflow: 'The workflow is no longer in the plans directory.',
  invalid_workflow: 'The workflow does not resolve over this project’s configuration.',
  environment: 'The run did not start. Its job log says why: `vinta-ai-maestro logs`.',
  provision: 'The lanes could not be provisioned. `vinta-ai-maestro doctor` says why.',
}

/** The choices for `--decide-after`; `''` sends none. */
const DECIDE_AFTER: readonly { readonly value: string; readonly label: string }[] = [
  { value: '', label: 'the ui’s setting' },
  { value: '15m', label: '15 minutes' },
  { value: '30m', label: '30 minutes' },
  { value: '1h', label: '1 hour' },
  { value: '4h', label: '4 hours' },
  { value: 'off', label: 'never: wait for a person' },
]

export function StartRun({
  workflows,
  workflowId,
  disabled = false,
}: {
  readonly workflows: Pick<WorkflowClient, 'start'>
  readonly workflowId: string
  /** Shown but not offered — unsaved edits, say, which the run would not see. */
  readonly disabled?: boolean
}): ReactElement {
  const [confirming, setConfirming] = useState(false)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [waited, setWaited] = useState(0)
  const [decideAfter, setDecideAfter] = useState('')

  useEffect(() => {
    if (!starting) return
    setWaited(0)
    const began = Date.now()
    const tick = setInterval(() => setWaited(Math.floor((Date.now() - began) / 1000)), 1000)
    return () => clearInterval(tick)
  }, [starting])

  async function start(): Promise<void> {
    setStarting(true)
    setError(null)
    try {
      const runId = await workflows.start(workflowId, decideAfter === '' ? {} : { decideAfter })
      location.hash = `#/runs/${encodeURIComponent(runId)}`
    } catch (reason: unknown) {
      setError(
        reason instanceof WorkflowRefused
          ? (REFUSALS[reason.code] ?? `The run was refused (${reason.code}).`)
          : 'The daemon could not be reached.',
      )
      setStarting(false)
      setConfirming(false)
    }
  }

  return (
    <span className="flex flex-wrap items-center gap-1.5 text-[13px]" data-start-run>
      {confirming ? (
        <>
          {starting ? (
            <span data-start-run-waiting>
              Starting the run ({waited}s): checking the environment, cutting the plan branch and
              provisioning a worktree per lane. Its monitor opens once the run is under way.
            </span>
          ) : (
            <>
              <span>Start a run? The coordinator decides a question nobody answers after</span>
              <NativeSelect
                size="sm"
                aria-label="When the coordinator decides a question nobody answered"
                title="An agent's question waits this long for a person before the run coordinator decides it. Its decisions are listed on the plan's pull request."
                data-field="decide-after"
                className="text-[13px]"
                value={decideAfter}
                onChange={(event) => setDecideAfter(event.target.value)}
              >
                {DECIDE_AFTER.map((choice) => (
                  <NativeSelectOption key={choice.value} value={choice.value}>
                    {choice.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </>
          )}
          <Button
            type="button"
            size="sm"
            data-action="start-run-confirm"
            disabled={starting}
            onClick={() => void start()}
          >
            Start
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={starting}
            onClick={() => setConfirming(false)}
          >
            Cancel
          </Button>
        </>
      ) : (
        <Button
          type="button"
          size="sm"
          data-action="start-run"
          disabled={disabled}
          onClick={() => setConfirming(true)}
        >
          <PlayIcon />
          Start run
        </Button>
      )}
      {error !== null && (
        <span className="basis-full text-tone-error-foreground" role="alert" data-start-run-error>
          {error}
        </span>
      )}
    </span>
  )
}
