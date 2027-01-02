import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { setTimeout as networkDelay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  CONTROLLER_BOT_ID,
  EVENTS,
  LEASE_MS,
  OWNER_ID,
  PROFILES,
  dispatchHostedWorker,
  macStatusRoute,
  parseNextLink,
  validateEvent,
  validateProfile,
  validateSha,
  validateSuites,
  validateWorkflowFile,
  waitForIsolatedMac,
} from "../scripts/macos-capacity.mjs";

const repo = "fitchmultz/example";
const sha = "ab".repeat(20);
const repoPath = `/repos/${repo}`;
const runPath = `${repoPath}/actions/runs/88`;
const jobsPath = `${runPath}/jobs?per_page=30`;
const statusPath = `${repoPath}/commits/${sha}/statuses?per_page=100`;
const runUrl = `https://github.com/${repo}/actions/runs/88`;
const context = "macOS capacity / 123.2 / xcode-27:first-suite,second.suite";
const start = Date.parse("2026-12-31T12:00:00Z");
const common = { repo, sha, profile: "xcode-27", suites: "first-suite,second.suite" };
const hosted = { ...common, workflow: "ci.yml", event: "pull_request" };
const local = { ...common, runId: "123", attempt: "2" };

/** @typedef {{path: string, method: string, headers: Headers, body: unknown, signal: AbortSignal | null | undefined, elapsed: number}} RequestInfo */
/** @param {(request: RequestInfo) => Response | Promise<Response>} respond */
function fixture(respond) {
  let elapsed = 0;
  /** @type {RequestInfo[]} */
  const calls = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {typeof fetch} */
  const fetcher = async (input, options) => {
    assert.ok(input instanceof URL);
    assert.equal(input.origin, "https://api.github.com");
    const call = {
      path: input.pathname + input.search,
      method: options?.method ?? "GET",
      headers: new Headers(options?.headers),
      body: options?.body,
      signal: options?.signal,
      elapsed,
    };
    calls.push(call);
    return respond(call);
  };
  return {
    calls,
    warnings,
    elapsed: () => elapsed,
    deps: {
      fetch: fetcher,
      token: "test-token",
      warn: (/** @type {string} */ message) => warnings.push(message),
      now: () => start + elapsed,
      sleep: async (/** @type {number} */ ms) => {
        assert.ok(ms > 0);
        elapsed += ms;
      },
    },
  };
}

/** @param {RequestInfo} call */
function dispatch(call) {
  assert.equal(call.path, `${repoPath}/actions/workflows/ci.yml/dispatches`);
  assert.equal(call.method, "POST");
  return Response.json({
    workflow_run_id: 88,
    run_url: `https://api.github.com${runPath}`,
    html_url: runUrl,
  });
}

/** @param {number} runnerId @param {string | null} conclusion @param {string} [label] */
const job = (runnerId, conclusion, label = common.profile) => ({
  runner_id: runnerId,
  started_at: "2026-12-31T12:00:00Z", // GitHub also sets this on unassigned cancellations.
  labels: [label],
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  steps: runnerId > 0 ? [{ conclusion }] : [],
});
/** @param {readonly unknown[]} rows @param {Record<string, string>} [headers] */
const jobs = (rows, headers = {}) => Response.json({ jobs: rows }, { headers });
/** @param {string | null} conclusion */
const run = (conclusion) =>
  Response.json({ status: conclusion === null ? "in_progress" : "completed", conclusion });

/** @param {string} state @param {string} description @param {Partial<{id: number | string, context: string, elapsed: number, updatedElapsed: number}>} [overrides] */
function status(
  state,
  description,
  {
    id = CONTROLLER_BOT_ID,
    context: statusContext = context,
    elapsed = 0,
    updatedElapsed = elapsed,
  } = {},
) {
  return {
    state,
    description,
    context: statusContext,
    created_at: new Date(start + elapsed).toISOString(),
    updated_at: new Date(start + updatedElapsed).toISOString(),
    creator: { id, login: "fitchmultz" },
  };
}

await test("validate the public input contract and reject ambiguous values before contacting GitHub", () => {
  for (const profile of PROFILES) {
    assert.equal(validateProfile(profile), profile);
  }
  for (const event of EVENTS) {
    assert.equal(validateEvent(event), event);
  }
  assert.equal(validateSuites("a.b_4-x,second"), "a.b_4-x,second");
  assert.equal(validateSuites("a".repeat(128)).length, 128);
  assert.equal(validateSha(sha), sha);
  assert.equal(validateWorkflowFile("ci.yaml"), "ci.yaml");
  for (const value of [undefined, 9, "", "linux", "macos-26\n"]) {
    assert.throws(() => validateProfile(value), /profile/);
  }
  for (const value of [
    "first,first",
    "a,b,a",
    "",
    "a,",
    "a,,b",
    "a b",
    "a/b",
    "a\n",
    "Case",
    "a".repeat(129),
  ]) {
    assert.throws(() => validateSuites(value), /suite/);
  }
  for (const value of [sha.slice(1), sha.toUpperCase(), `${sha}\n`, "main"]) {
    assert.throws(() => validateSha(value), /commit SHA/);
  }
  assert.throws(() => validateEvent("pull_request_target"), /event/);
  for (const value of ["../ci.yml", "ci.js", "ci.yaml?test", "CI.yml\n"]) {
    assert.throws(() => validateWorkflowFile(value), /workflow filename/);
  }
});

await test("dispatch uses the 2026-03-10 run-details contract and conditional job requests", async () => {
  const f = fixture((call) => {
    if (call.method === "POST") {
      assert.equal(call.headers.get("X-GitHub-Api-Version"), "2026-03-10");
      assert.equal(call.headers.get("authorization"), "Bearer test-token");
      assert.equal(call.headers.get("content-type"), "application/json");
      assert.ok(typeof call.body === "string");
      assert.deepEqual(JSON.parse(call.body), {
        ref: "main",
        inputs: {
          mac_worker: "true",
          mac_sha: sha,
          mac_profile: common.profile,
          mac_suite: common.suites,
          mac_event: "pull_request",
        },
      });
      return dispatch(call);
    }
    if (call.path === runPath) {
      return run(call.elapsed >= 10_000 ? "success" : null);
    }
    assert.equal(call.path, jobsPath);
    if (call.elapsed === 0) {
      assert.equal(call.headers.get("if-none-match"), null);
      return jobs([job(42, null)], { etag: '"running"' });
    }
    assert.equal(call.headers.get("if-none-match"), '"running"');
    return call.elapsed < 10_000
      ? new Response(null, { status: 304 })
      : jobs([job(0, "skipped"), job(42, "success")]);
  });
  const result = await dispatchHostedWorker({ ...hosted, ...f.deps, pickupTimeoutMs: 1_000 });
  assert.equal(f.elapsed(), 10_000);
  assert.equal(result.route, "hosted-passed");
  assert.equal(result.runUrl, runUrl);
});

await test("bootstrap 404 and 422 fall through but auth, legacy and malformed responses fail", async () => {
  for (const http of [404, 422, 403, 204, 502, 429]) {
    const f = fixture(() => new Response(null, { status: http }));
    const result = dispatchHostedWorker({ ...hosted, ...f.deps });
    if (http === 404 || http === 422) {
      assert.equal((await result).route, "unconfigured");
    } else {
      await assert.rejects(result, new RegExp(`HTTP ${http}`));
    }
    assert.equal(f.calls.length, 1);
  }
  const f = fixture(() => Response.json({ workflow_run_id: "88" }));
  await assert.rejects(
    dispatchHostedWorker({ ...hosted, ...f.deps }),
    /Missing hosted worker run ID/,
  );
});

await test("a test failure fails immediately; a cancelled unassigned job with started_at does not", async () => {
  const failed = fixture((call) => {
    if (call.path === jobsPath) {
      return jobs([job(42, "failure")]);
    }
    return call.path === runPath ? run(null) : dispatch(call);
  });
  await assert.rejects(dispatchHostedWorker({ ...hosted, ...failed.deps }), {
    message: `Hosted macOS worker failed: ${runUrl}`,
  });
  assert.equal(failed.elapsed(), 0);
  assert.equal(failed.calls.length, 3);

  const cancelled = fixture((call) => {
    if (call.path === jobsPath) {
      return jobs([job(0, "cancelled")]);
    }
    return call.path === runPath ? run("cancelled") : dispatch(call);
  });
  assert.equal(
    (await dispatchHostedWorker({ ...hosted, ...cancelled.deps })).route,
    "not-acquired",
  );
  assert.equal(cancelled.calls.length, 3);
});

await test("hosts with all skipped jobs or an assigned cancellation cannot report a pass", async () => {
  for (const [rows, conclusion] of /** @type {const} */ ([
    [[job(0, "skipped")], "success"],
    [[job(23, "cancelled")], "cancelled"],
    [[{ ...job(23, "cancelled"), steps: [] }], "cancelled"],
  ])) {
    const f = fixture((call) => {
      if (call.path === jobsPath) {
        return jobs(rows);
      }
      return call.path === runPath ? run(conclusion) : dispatch(call);
    });
    await assert.rejects(dispatchHostedWorker({ ...hosted, ...f.deps }), {
      message: `Hosted macOS worker completed without passing: ${runUrl}`,
    });
    assert.equal(f.elapsed(), 0);
  }
});

await test("cancellation fails after runner acquisition even if a later job response loses its runner ID", async () => {
  const f = fixture((call) => {
    if (call.path === jobsPath) {
      return jobs([call.elapsed === 0 ? { ...job(23, null), steps: [] } : job(0, "cancelled")]);
    }
    return call.path === runPath ? run(call.elapsed === 0 ? null : "cancelled") : dispatch(call);
  });
  await assert.rejects(dispatchHostedWorker({ ...hosted, ...f.deps }), /completed without passing/);
  assert.equal(f.elapsed(), 5_000);
});

await test("an unrelated Linux job does not count as macOS pickup", async () => {
  const f = fixture((call) => {
    if (call.path === jobsPath) {
      return jobs([job(99, "success", "ubuntu-latest"), job(0, "cancelled", "macos-26")]);
    }
    return call.path === runPath ? run("cancelled") : dispatch(call);
  });
  assert.equal(
    (await dispatchHostedWorker({ ...hosted, ...f.deps, profile: "macos-26" })).route,
    "not-acquired",
  );
});

await test("an initially empty jobs list waits for the dispatched macOS job to appear", async () => {
  const f = fixture((call) => {
    if (call.path === jobsPath) {
      return jobs(call.elapsed === 0 ? [] : [job(42, call.elapsed < 10_000 ? null : "success")]);
    }
    return call.path === runPath ? run(call.elapsed < 10_000 ? null : "success") : dispatch(call);
  });
  assert.equal((await dispatchHostedWorker({ ...hosted, ...f.deps })).route, "hosted-passed");
  assert.equal(f.elapsed(), 10_000);
});

for (const missingJobs of [false, true]) {
  await test(`initial run${missingJobs ? " and jobs" : ""} 404s retry until the worker passes`, async () => {
    const f = fixture((call) => {
      if (call.path === runPath) {
        if (call.elapsed < 10_000) {
          return new Response(null, { status: 404 });
        }
        return call.elapsed <= 10_000
          ? Response.json({ status: "queued", conclusion: null })
          : run(call.elapsed < 25_000 ? null : "success");
      }
      if (call.path === jobsPath) {
        if (missingJobs && call.elapsed < 20_000) {
          return new Response(null, { status: 404 });
        }
        return jobs([
          job(call.elapsed <= 10_000 ? 0 : 42, call.elapsed < 25_000 ? null : "success"),
        ]);
      }
      return dispatch(call);
    });
    const result = await dispatchHostedWorker({
      ...hosted,
      ...f.deps,
      visibilityTimeoutMs: 12_000,
    });
    assert.equal(result.route, "hosted-passed");
    assert.equal(result.runUrl, runUrl);
    assert.equal(f.elapsed(), 25_000);
    assert.equal(f.warnings.length, missingJobs ? 2 : 1);
    assert.ok(f.warnings[0]?.includes(`https://api.github.com${runPath}`) === true);
    if (missingJobs) {
      assert.ok(f.warnings[1]?.includes(`https://api.github.com${jobsPath}`) === true);
    }
  });
}

await test("a 404 after the run or jobs endpoint is visible fails immediately", async () => {
  for (const missingPath of [runPath, jobsPath]) {
    const f = fixture((call) => {
      if (call.path === missingPath && call.elapsed > 0) {
        return new Response(null, { status: 404 });
      }
      if (call.path === runPath) {
        return run(null);
      }
      if (call.path === jobsPath) {
        // Reading the run establishes its visibility even if its jobs are still unavailable.
        return missingPath === runPath
          ? new Response(null, { status: 404 })
          : jobs([job(42, null)]);
      }
      return dispatch(call);
    });
    await assert.rejects(dispatchHostedWorker({ ...hosted, ...f.deps }), {
      message: `GET ${missingPath.replace(/\?.*$/, "")}: HTTP 404`,
    });
    assert.equal(f.elapsed(), 5_000);
  }
});

await test("a persistently invisible run fails within its visibility or pickup limit without cancellation", async () => {
  for (const [limits, elapsed] of /** @type {const} */ ([
    [{}, 30_000],
    [{ visibilityTimeoutMs: 12_000 }, 12_000],
    [{ pickupTimeoutMs: 7_000 }, 7_000],
  ])) {
    const f = fixture((call) =>
      call.path === runPath ? new Response(null, { status: 404 }) : dispatch(call),
    );
    await assert.rejects(dispatchHostedWorker({ ...hosted, ...f.deps, ...limits }), {
      message: `GET ${runPath}: HTTP 404`,
    });
    assert.equal(f.warnings.length, 1);
    assert.equal(f.elapsed(), elapsed);
  }
});

await test("a completed run with persistently invisible jobs fails within the jobs visibility limit", async () => {
  const f = fixture((call) => {
    if (call.path === runPath) {
      return call.elapsed === 0 ? new Response(null, { status: 404 }) : run("success");
    }
    if (call.path === jobsPath) {
      return new Response(null, { status: 404 });
    }
    return dispatch(call);
  });
  await assert.rejects(
    dispatchHostedWorker({
      ...hosted,
      ...f.deps,
      pickupTimeoutMs: 10_000,
      visibilityTimeoutMs: 27_000,
    }),
    { message: `GET ${runPath}/jobs: HTTP 404` },
  );
  assert.equal(f.elapsed(), 32_000);
  assert.equal(f.warnings.length, 2);
});

await test("a jobs page 2 404 fails immediately even on the first poll", async () => {
  const next = `${runPath}/jobs?per_page=30&page=2`;
  const f = fixture((call) => {
    if (call.path === runPath) {
      return run(null);
    }
    if (call.path === jobsPath) {
      return jobs([job(42, null)], { link: `<https://api.github.com${next}>; rel="next"` });
    }
    return call.path === next ? new Response(null, { status: 404 }) : dispatch(call);
  });
  await assert.rejects(dispatchHostedWorker({ ...hosted, ...f.deps }), {
    message: `GET ${runPath}/jobs: HTTP 404`,
  });
  assert.equal(f.elapsed(), 0);
  assert.equal(f.warnings.length, 0);
});

await test("read run detail before jobs and retry a completed run whose job snapshot still lags", async () => {
  for (const stale of [job(42, null), { ...job(42, "success"), status: "in_progress" }]) {
    const f = fixture((call) => {
      if (call.path === jobsPath) {
        return jobs([call.elapsed === 0 ? stale : job(42, "success")]);
      }
      return call.path === runPath ? run("success") : dispatch(call);
    });
    const result = await dispatchHostedWorker({ ...hosted, ...f.deps, pickupTimeoutMs: 1_000 });
    assert.equal(result.route, "hosted-passed");
    assert.equal(f.elapsed(), 5_000);
    assert.deepEqual(
      f.calls.slice(1).map(({ path }) => path),
      [runPath, jobsPath, runPath, jobsPath],
    );
  }
});

const transientResponses = [
  () => {
    throw new DOMException("fixture: connection aborted", "AbortError");
  },
  () => {
    throw new DOMException("fixture: request timed out", "TimeoutError");
  },
  () => {
    throw new TypeError("fixture: fetch failed");
  },
  () => new Response(null, { status: 502 }),
  () => new Response(null, { status: 429 }),
];

await test("transient jobs GET errors retry without losing acquisition or the cached ETag", async () => {
  for (const transient of transientResponses) {
    const f = fixture((call) => {
      if (call.path === jobsPath) {
        if (call.elapsed === 0) {
          return jobs([job(42, null)], { etag: '"picked-up"' });
        }
        assert.equal(call.headers.get("if-none-match"), '"picked-up"');
        return call.elapsed === 5_000 ? transient() : jobs([job(42, "success")]);
      }
      return call.path === runPath ? run(call.elapsed < 10_000 ? null : "success") : dispatch(call);
    });
    assert.equal(
      (await dispatchHostedWorker({ ...hosted, ...f.deps, pickupTimeoutMs: 1_000 })).route,
      "hosted-passed",
    );
    assert.equal(f.elapsed(), 10_000);
    assert.equal(f.warnings.length, 1);
  }
});

await test("a transient jobs error at the pickup deadline never cancels a worker with unknown assignment", async () => {
  for (const transient of transientResponses) {
    const f = fixture((call) => {
      if (call.path === runPath) {
        return run(call.elapsed > 10_000 ? "success" : null);
      }
      if (call.path === jobsPath) {
        if (call.elapsed === 10_000) {
          return transient();
        }
        return jobs([call.elapsed > 10_000 ? job(42, "success") : job(0, null)]);
      }
      return dispatch(call); // Asserts that no cancellation POST is made.
    });
    assert.equal(
      (await dispatchHostedWorker({ ...hosted, ...f.deps, pickupTimeoutMs: 10_000 })).route,
      "hosted-passed",
    );
    assert.equal(f.elapsed(), 15_000);
    assert.equal(f.warnings.length, 1);
  }
});

await test("unverifiable pickup fails closed after a bounded wait without cancelling", async () => {
  const f = fixture((call) => {
    if (call.path === runPath) {
      return run(null);
    }
    if (call.path === jobsPath) {
      return call.elapsed < 10_000 ? jobs([job(0, null)]) : new Response(null, { status: 502 });
    }
    return dispatch(call);
  });
  await assert.rejects(
    dispatchHostedWorker({ ...hosted, ...f.deps, pickupTimeoutMs: 10_000 }),
    /Could not confirm hosted macOS runner pickup/,
  );
  assert.equal(f.elapsed(), 30_000);
});

await test("cancellation at the pickup deadline handles a late success, a real failure, and no pickup", async () => {
  for (const outcome of ["success", "failure", "cancelled"]) {
    let cancelSent = false;
    const f = fixture((call) => {
      if (call.path === `${runPath}/cancel`) {
        assert.equal(call.elapsed, 120_000);
        assert.equal(call.method, "POST");
        cancelSent = true;
        return new Response(null, { status: 202 });
      }
      if (call.path === jobsPath) {
        const concluded = cancelSent && call.elapsed >= 125_000;
        return jobs([
          job(concluded && outcome !== "cancelled" ? 97 : 0, concluded ? outcome : null),
        ]);
      }
      if (call.path === runPath) {
        return run(cancelSent && call.elapsed >= 125_000 ? outcome : null);
      }
      return dispatch(call);
    });
    const result = dispatchHostedWorker({ ...hosted, ...f.deps });
    if (outcome === "failure") {
      await assert.rejects(result, /worker failed/);
      assert.equal(f.elapsed(), 125_000);
    } else {
      assert.equal((await result).route, outcome === "success" ? "hosted-passed" : "stalled");
      assert.equal(f.elapsed(), outcome === "success" ? 125_000 : 135_000);
    }
    assert.equal(f.calls.filter((call) => call.path.endsWith("/cancel")).length, 1);
  }
});

await test("HTTP 409 uses the completed run result immediately without masking an assigned failure", async () => {
  for (const outcome of ["success", "failure", "assigned-cancel", "unassigned-cancel"]) {
    const conclusion = outcome.endsWith("cancel") ? "cancelled" : outcome;
    let conflict = false;
    const f = fixture((call) => {
      if (call.path === `${runPath}/cancel`) {
        assert.equal(conflict, false);
        conflict = true;
        return new Response(null, { status: 409 });
      }
      if (call.path === jobsPath) {
        const runner = !conflict || outcome === "unassigned-cancel" ? 0 : 23;
        const row = job(runner, conflict ? conclusion : null);
        // No step records are required to establish that GitHub assigned a runner.
        return jobs([outcome === "success" ? row : { ...row, steps: [] }]);
      }
      return call.path === runPath ? run(conflict ? conclusion : null) : dispatch(call);
    });
    const result = dispatchHostedWorker({ ...hosted, ...f.deps, pickupTimeoutMs: 10_000 });
    if (outcome === "success" || outcome === "unassigned-cancel") {
      assert.equal((await result).route, outcome === "success" ? "hosted-passed" : "not-acquired");
    } else {
      await assert.rejects(result, /completed without passing/);
    }
    assert.ok(conflict);
    assert.equal(f.elapsed(), 10_000);
  }
});

await test("a transient cancellation HTTP error is retried within the pickup grace period", async () => {
  let cancelRequests = 0;
  const f = fixture((call) => {
    if (call.path === `${runPath}/cancel`) {
      cancelRequests += 1;
      return new Response(null, { status: cancelRequests === 1 ? 502 : 202 });
    }
    if (call.path === jobsPath) {
      return jobs([job(0, null)]);
    }
    return call.path === runPath ? run(null) : dispatch(call);
  });
  const result = await dispatchHostedWorker({ ...hosted, ...f.deps, pickupTimeoutMs: 10_000 });
  assert.equal(result.route, "stalled");
  assert.equal(f.elapsed(), 30_000);
  assert.equal(cancelRequests, 2);
  assert.equal(f.warnings.length, 1);
  const firstCancel = f.calls.findIndex(({ path }) => path.endsWith("/cancel"));
  assert.deepEqual(
    f.calls.slice(firstCancel + 1, firstCancel + 4).map(({ path }) => path),
    [runPath, jobsPath, `${runPath}/cancel`],
  );
});

await test("a worker that acquires a runner after an unsuccessful cancel POST is not cancelled again", async () => {
  let cancelRequests = 0;
  const f = fixture((call) => {
    if (call.path === `${runPath}/cancel`) {
      cancelRequests += 1;
      assert.equal(cancelRequests, 1);
      return new Response(null, { status: 502 });
    }
    if (call.path === jobsPath) {
      return jobs([cancelRequests === 0 ? job(0, null) : job(42, "success")]);
    }
    return call.path === runPath ? run(cancelRequests === 0 ? null : "success") : dispatch(call);
  });
  assert.equal(
    (await dispatchHostedWorker({ ...hosted, ...f.deps, pickupTimeoutMs: 10_000 })).route,
    "hosted-passed",
  );
  assert.equal(cancelRequests, 1);
  assert.equal(f.elapsed(), 15_000);
});

await test("an acquired hosted job gets 94m by default or the configured CI budget", async () => {
  for (const budget of [{}, { hardStopMs: 119 * 60_000 }]) {
    const f = fixture((call) => {
      if (call.path === jobsPath || call.path === runPath) {
        return call.path === jobsPath ? jobs([job(98, null)]) : run(null);
      }
      return dispatch(call);
    });
    await assert.rejects(
      dispatchHostedWorker({ ...hosted, ...f.deps, ...budget }),
      /exceeded the CI time budget/,
    );
    assert.equal(f.elapsed(), budget.hardStopMs ?? 94 * 60_000);
  }
});

await test("the CLI accepts one minute with default or longer pickup and claim windows", () => {
  const preload = `globalThis.fetch = async (url) => {
    const replies = new Map([
      [${JSON.stringify(`${repoPath}/actions/workflows/ci.yml/dispatches`)}, {"workflow_run_id": 88}],
      [${JSON.stringify(runPath)}, {"status": "completed", "conclusion": "success"}],
      [${JSON.stringify(jobsPath)}, {jobs: [${JSON.stringify(job(42, "success"))}]}],
      [${JSON.stringify(statusPath)}, [${JSON.stringify(status("success", "Passed on isolated macOS VM"))}]],
    ]);
    const path = url.pathname + url.search;
    if (!replies.has(path)) throw new Error("Unexpected fixture URL: " + path);
    return Response.json(replies.get(path));
  };`;
  const script = fileURLToPath(new URL("../scripts/macos-capacity.mjs", import.meta.url));
  const env = {
    GITHUB_REPOSITORY: repo,
    GITHUB_SHA: sha,
    GITHUB_RUN_ID: local.runId,
    GITHUB_RUN_ATTEMPT: local.attempt,
    GITHUB_EVENT_NAME: hosted.event,
    MAC_PROFILE: common.profile,
    MAC_SUITE: common.suites,
    MAC_WORKFLOW: hosted.workflow,
    MAC_TIMEOUT_MINUTES: "1",
  };
  /** @param {string} command @param {string} pickup @param {string} claim */
  const invoke = (command, pickup, claim) =>
    spawnSync(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, script, command],
      {
        env: { ...env, MAC_PICKUP_TIMEOUT_SECONDS: pickup, MAC_CLAIM_TIMEOUT_SECONDS: claim },
        encoding: "utf8",
        timeout: 5_000,
      },
    );
  for (const [command, expected] of /** @type {const} */ ([
    ["hosted", "Hosted macOS worker passed."],
    ["local", "Passed on isolated macOS VM"],
  ])) {
    for (const [pickup, claim] of /** @type {const} */ ([
      ["120", "90"],
      ["3601", "3601"],
    ])) {
      const result = invoke(command, pickup, claim);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes(expected));
    }
    for (const invalid of ["0", "1.5"]) {
      const result = invoke(command, invalid, invalid);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Invalid macOS CI time budget/);
    }
  }
});

await test("short CI budgets leave time for both final cancellation reads and clamp the local claim", async () => {
  const hardStopMs = 54_000; // One minute less the CLI's six-second safety margin.
  let cancelled = false;
  const worker = fixture(async (call) => {
    if (call.path === `${runPath}/cancel`) {
      cancelled = true;
      return new Response(null, { status: 202 });
    }
    if (cancelled) {
      assert.ok(call.signal instanceof AbortSignal);
      await networkDelay(10, undefined, { signal: call.signal });
    }
    if (call.path === jobsPath) {
      return jobs([job(0, cancelled ? "cancelled" : null)]);
    }
    return call.path === runPath ? run(cancelled ? "cancelled" : null) : dispatch(call);
  });
  assert.equal(
    (await dispatchHostedWorker({ ...hosted, ...worker.deps, hardStopMs })).route,
    "stalled",
  );
  assert.ok(cancelled);
  assert.deepEqual(
    worker.calls.slice(-2).map(({ path }) => path),
    [runPath, jobsPath],
  );
  assert.ok(worker.elapsed() < hardStopMs);
  assert.deepEqual(worker.warnings, []);
  const isolated = fixture(() => Response.json([]));
  assert.equal(
    (await waitForIsolatedMac({ ...local, ...isolated.deps, hardStopMs })).route,
    "hosted-fallback",
  );
  assert.equal(isolated.elapsed(), hardStopMs);
});

await test("pagination recognizes GitHub next links without matching text in other parameters", () => {
  assert.equal(parseNextLink(null), null);
  assert.equal(parseNextLink('<x>; rel="prev"; title="rel=next"'), null);
  assert.equal(
    parseNextLink('<x>; title="article, updated"; rel="prev", <?a=1,2>; rel="next alternate"'),
    "?a=1,2",
  );
});

await test("status polling reads >100 statuses, ignores spoofed creators and wrong attempts, and caches each page", async () => {
  const next = `${statusPath}&page=2`;
  const extras = Array.from({ length: 100 }, () =>
    status("failure", "unrelated", { context: "unrelated" }),
  );
  const f = fixture((call) => {
    assert.equal(call.method, "GET");
    if (call.path === statusPath) {
      if (call.elapsed > 0) {
        assert.equal(call.headers.get("if-none-match"), '"page-one"');
        return new Response(null, { status: 304 });
      }
      return Response.json(extras, {
        headers: { etag: '"page-one"', link: `<${next}>; rel="next"` },
      });
    }
    assert.equal(call.path, next);
    if (call.elapsed > 0) {
      assert.equal(call.headers.get("if-none-match"), '"page-two"');
      return Response.json([
        status("success", "Passed on isolated macOS VM", {
          id: OWNER_ID,
          context: context.toUpperCase(),
        }),
      ]);
    }
    return Response.json(
      [
        status("success", "Passed on isolated macOS VM", { id: String(OWNER_ID) }),
        status("failure", "should not stop the run", { id: 50 }),
        status("success", "Hosted fallback", { context: context.replace("123.2", "123.1") }),
        status("pending", "Running on isolated macOS VM"),
      ],
      { headers: { etag: '"page-two"' } },
    );
  });
  assert.equal((await waitForIsolatedMac({ ...local, ...f.deps })).route, "local-passed");
  assert.equal(f.calls.length, 4);
});

await test("transient statuses GET errors preserve the lease and retry with the cached ETag", async () => {
  for (const transient of transientResponses) {
    const f = fixture((call) => {
      assert.equal(call.path, statusPath);
      if (call.elapsed === 0) {
        return Response.json([status("pending", "Running on isolated macOS VM")], {
          headers: { etag: '"lease"' },
        });
      }
      assert.equal(call.headers.get("if-none-match"), '"lease"');
      return call.elapsed === 5_000
        ? transient()
        : Response.json([status("success", "Passed on isolated macOS VM")]);
    });
    assert.equal(
      (await waitForIsolatedMac({ ...local, ...f.deps, claimTimeoutMs: 1_000 })).route,
      "local-passed",
    );
    assert.equal(f.elapsed(), 10_000);
    assert.equal(f.warnings.length, 1);
  }
  const expired = fixture((call) =>
    call.elapsed === 0
      ? Response.json([status("pending", "Running on isolated macOS VM")])
      : new Response(null, { status: 502 }),
  );
  assert.equal((await waitForIsolatedMac({ ...local, ...expired.deps })).route, "hosted-fallback");
  assert.equal(expired.elapsed(), LEASE_MS);
});

await test("status pagination refuses another origin and stops after ten same-origin pages", async () => {
  const unsafe = fixture(() =>
    Response.json([], { headers: { link: '<https://external.invalid/>; rel="next"' } }),
  );
  await assert.rejects(
    waitForIsolatedMac({ ...local, ...unsafe.deps }),
    /Invalid GitHub pagination URL/,
  );
  assert.equal(unsafe.calls.length, 1);
  const bounded = fixture((call) => {
    const current = Number(
      new URL(call.path, "https://api.github.com").searchParams.get("page") ?? 1,
    );
    assert.ok(current <= 10);
    return Response.json([], {
      headers: { link: `<${statusPath}&page=${current + 1}>; rel="next"` },
    });
  });
  assert.equal(
    (await waitForIsolatedMac({ ...local, ...bounded.deps, claimTimeoutMs: 0 })).route,
    "hosted-fallback",
  );
  assert.equal(bounded.calls.length, 10);
});

await test("no claim falls back at 90s; controller fallback and failure are terminal", async () => {
  const unclaimed = fixture(() => Response.json([]));
  assert.equal(
    (await waitForIsolatedMac({ ...local, ...unclaimed.deps })).route,
    "hosted-fallback",
  );
  assert.equal(unclaimed.elapsed(), 90_000);
  const explicit = fixture(() => Response.json([status("success", "Hosted fallback")]));
  assert.equal((await waitForIsolatedMac({ ...local, ...explicit.deps })).route, "hosted-fallback");
  assert.equal(explicit.calls.length, 1);
  const failed = fixture(() =>
    Response.json([status("failure", "Failed on isolated macOS VM:\n\u001bfirst-suite")]),
  );
  await assert.rejects(waitForIsolatedMac({ ...local, ...failed.deps }), {
    message: "Isolated macOS status: Failed on isolated macOS VM:  first-suite",
  });
  assert.equal(failed.calls.length, 1);
  for (const value of [
    status("error", "error"),
    status("success", "unexpected"),
    status("pending", "unexpected"),
  ]) {
    assert.throws(() => macStatusRoute(value), /Isolated macOS status/);
  }
});

/** @param {number} elapsed */
function queuedHeartbeat(elapsed) {
  const interval = 45_000;
  return status("pending", "Queued for isolated macOS VM", {
    updatedElapsed: elapsed - (elapsed % interval),
  });
}

await test("45s queued heartbeats keep a job alive beyond 150s until it passes locally", async () => {
  const f = fixture(({ elapsed }) => {
    if (elapsed >= 225_000) {
      return Response.json([status("success", "Passed on isolated macOS VM", { elapsed })]);
    }
    return Response.json([queuedHeartbeat(elapsed)]);
  });
  assert.equal((await waitForIsolatedMac({ ...local, ...f.deps })).route, "local-passed");
  assert.equal(f.elapsed(), 225_000);
});

await test("a queued job falls back 150s after its last fresh heartbeat", async () => {
  const lastHeartbeat = 90_000;
  const f = fixture(({ elapsed }) =>
    Response.json([queuedHeartbeat(Math.min(lastHeartbeat, elapsed))]),
  );
  assert.equal((await waitForIsolatedMac({ ...local, ...f.deps })).route, "hosted-fallback");
  assert.equal(f.elapsed(), lastHeartbeat + LEASE_MS);
});

await test("the hard stop caps the wait for a queued job with fresh heartbeats", async () => {
  const hardStopMs = 202_000;
  const f = fixture(({ elapsed }) => Response.json([queuedHeartbeat(elapsed)]));
  assert.equal(
    (await waitForIsolatedMac({ ...local, ...f.deps, hardStopMs })).route,
    "hosted-fallback",
  );
  assert.equal(f.elapsed(), hardStopMs);
});

await test("running refreshes the lease across the claim deadline, then stale or hard-stop receipts fall back", async () => {
  for (const hardStopMs of [500_000, 225_000]) {
    const f = fixture((call) => {
      if (call.elapsed === 0) {
        return Response.json([status("pending", "Queued for isolated macOS VM")]);
      }
      const heartbeat = Math.min(call.elapsed, 120_000);
      return Response.json([
        status("pending", "Running on isolated macOS VM", { elapsed: heartbeat }),
      ]);
    });
    assert.equal(
      (await waitForIsolatedMac({ ...local, ...f.deps, hardStopMs })).route,
      "hosted-fallback",
    );
    assert.equal(f.elapsed(), Math.min(hardStopMs, 120_000 + LEASE_MS));
  }
});
