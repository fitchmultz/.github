import assert from "node:assert/strict";
import test from "node:test";
import { checkRunnerArchitecture } from "../scripts/workflow-architecture.mjs";

const labels = ["self-hosted", "Linux", "home-linux-isolated"];
const x86Url = "https://example.org/tool-linux-amd64.tar.gz";
const armUrl = "https://example.org/tool-linux-arm64.tar.gz";
const otherUrl = "https://example.org/tool";
const curl = `curl -fsSL ${x86Url}`;
const wget = "wget https://example.org/x86_64/tool";
const arm = `curl -fsSL ${armUrl}`;
const docker = "docker run --platform linux/amd64 image";
const switched = `case "$(uname -m)" in\n  x86_64) ${curl} ;;\n  aarch64) ${arm} ;;\nesac`;

/** @typedef {{ runner?: unknown, workflowEnv?: Record<string, string>, jobEnv?: Record<string, string>, workflowDefaults?: Record<string, unknown>, jobDefaults?: Record<string, unknown> }} WorkflowOpts */

/** @param {readonly Record<string, unknown>[]} steps @param {WorkflowOpts} [opts] */
function checkSteps(steps, opts = {}) {
  const { runner = labels, workflowEnv, jobEnv, workflowDefaults, jobDefaults } = opts;
  const file = ".github/workflows/arch.yml";
  const doc = {
    on: "push",
    ...(workflowEnv === undefined ? {} : { env: workflowEnv }),
    ...(workflowDefaults === undefined ? {} : { defaults: workflowDefaults }),
    jobs: {
      tools: {
        "runs-on": runner,
        ...(jobEnv === undefined ? {} : { env: jobEnv }),
        ...(jobDefaults === undefined ? {} : { defaults: jobDefaults }),
        steps,
      },
    },
  };
  checkRunnerArchitecture(file, (name) => {
    assert.equal(name, file);
    return doc;
  });
}

/** @param {readonly (string | Record<string, unknown>)[]} entries @param {WorkflowOpts} [opts] */
function assertRejected(entries, opts = {}) {
  for (const entry of entries) {
    const step = typeof entry === "string" ? { run: entry } : entry;
    assert.throws(
      () => checkSteps([step], opts),
      /tools step 1: home-linux-isolated/,
      typeof entry === "string" ? entry : JSON.stringify(entry),
    );
  }
}

await test("runner selection, env precedence, and shell defaults gate architecture checks", () => {
  const mixed = `\${{ github.event.repository.private && fromJSON('["self-hosted","macOS","ARM64"]') || fromJSON('${JSON.stringify(labels)}') }}`;
  /** @type {readonly [Record<string, unknown>, WorkflowOpts][]} */
  const rejected = [
    [{ run: 'curl "$URL"' }, { runner: { group: "home", labels }, workflowEnv: { URL: x86Url } }],
    [{ run: 'curl "$URL"' }, { workflowEnv: { URL: otherUrl }, jobEnv: { URL: x86Url } }],
    [{ env: { URL: x86Url }, run: 'wget "$URL"' }, {}],
    [{ run: curl }, { runner: mixed }],
    [
      { run: curl },
      { workflowDefaults: { run: { shell: "python" } }, jobDefaults: { run: { shell: "bash" } } },
    ],
    [{ run: curl, shell: "/bin/sh -e {0}" }, { workflowDefaults: { run: { shell: "python" } } }],
  ];
  for (const [step, opts] of rejected) {
    assertRejected([step], opts);
  }
  assert.throws(
    () => checkSteps([{ run: "echo ok" }], { runner: "${{ fromJSON('[not-json]') }}" }),
    /tools: invalid runs-on fromJSON/,
  );

  for (const runner of [[...labels, "X64"], [...labels, "ARM64"], "ubuntu-latest"]) {
    checkSteps([{ run: curl }, { run: docker }], { runner });
  }
  checkSteps([{ run: 'curl "$URL"' }], { workflowEnv: { URL: x86Url }, jobEnv: { URL: otherUrl } });
  checkSteps([{ env: { URL: "${{ env.TARGET }}" }, run: 'curl "$URL"' }], {
    workflowEnv: { TARGET: x86Url },
    jobEnv: { URL: x86Url, TARGET: otherUrl },
  });
  checkSteps([{ run: "if True:\n    print('ok')\n" }], {
    workflowDefaults: { run: { shell: "python" } },
  });
  checkSteps([{ run: "if True:\n    print('ok')\n", shell: "python" }], {
    jobDefaults: { run: { shell: "bash" } },
  });
});

await test("download targets, Docker platforms, and wrappers reject x86 sinks without false positives", () => {
  assertRejected([
    curl,
    wget,
    "curl https://example.org/${{ env.VERSION }}/tool_linux_amd64.zip",
    `curl -fsSLo tool --url=${x86Url}`,
    `curl --expand-url=${x86Url}`,
    `wget -O tool ${x86Url}`,
    'curl "https://example.org/download?os=linux&arch=x64"',
    'curl "https://example.org/release#linux-x86-64"',
    "curl HTTPS://EXAMPLE.ORG?AMD64",
    docker,
    "docker build --platform=Linux/AMD64/V3 .",
    "docker run --platform LINUX/X86_64 image",
    `sudo -Eu root ${docker}`,
    `sudo -R /chroot ${curl}`,
    `command -p -- ${curl}`,
    `env -iu FOO BAR=1 ${curl}`,
    `env -a mycurl ${curl}`,
    `sudo -u root env -u X command -- ${docker}`,
    'cmd=/usr/bin/cu; command -p -- "${cmd}rl/" https://example.org/amd64',
    `if test -f flag; then t=one; else t=two; fi; env TOKEN="$t" ${curl}`,
  ]);

  checkSteps([
    { run: `curl -H ${x86Url} -e ${x86Url} -A ${x86Url} -d ${x86Url} -o ${x86Url} ${otherUrl}` },
    {
      run: `curl --header ${x86Url} --referer ${x86Url} --output ${x86Url} --output-dir ${x86Url} --max-time ${x86Url} ${otherUrl}`,
    },
    { run: `wget -O ${x86Url} --referer ${x86Url} --base ${x86Url} ${otherUrl}` },
    { run: "wget --expand-url=https://example.org/amd64" },
    { run: `command -v curl ${curl}\ncommand -V docker ${docker}\ncommand -pv curl ${curl}` },
    {
      run: "curl https://example.org/box64/tool\ncurl https://amd64.example.org/arm64\ncurl https://example.org/prefixamd64\ncurl https://example.org/amd640\ncurl 'https://example.org/foo bar/amd64'",
    },
    { run: 'curl "https://example.org/tool-$(uname -m)"' },
    { run: "curl https://example.org/tool-${{ runner.arch == 'X64' && 'amd64' || 'arm64' }}" },
    { run: 'VAR=amd64\necho "$VAR"\ncurl "https://example.org/$$VAR"' },
    { run: 'arch=vamd64; curl "https://example.org/tool-${arch#v}"' },
    { run: `echo "${docker}"\n# ${curl}\necho amd64` },
    { run: "docker buildx build --platform=linux/amd64/v3,linux/arm64 ." },
    { run: "docker run my-image -- --platform linux/amd64" },
    {
      run: 'if [ -f flag ]; then tag=preview; image=worker; else tag=stable; image=api; fi; docker build -t "$tag" -t "--platform-tag-$tag" .; docker run "$image"',
    },
  ]);
});

await test("step if guards, shell conditionals, and case patterns require an ARM64-safe path", () => {
  assertRejected([
    `echo "$(uname -m)"\n${curl}`,
    `${switched}\n${curl}`,
    `case "$(uname -m)" in x86_64) ${curl} ;; esac`,
    `case "$(uname -m)" in arm64) ${arm} ;; *) ${curl} ;; esac`,
    `case "$(uname -m)" in a*) ${curl} ;; aarch64) echo ARM ;; esac`,
    `case "$(dpkg --print-architecture)" in a?m64) ${wget} ;; arm64) echo ARM ;; esac`,
    `case "$(uname -m)" in "a*") ${arm} ;; *) ${curl} ;; esac`,
    `case "$(uname -m)" in [[:upper:]]*) : ;; *) ${curl} ;; esac`,
    `case "$(uname -m)" in aarch64) : ;& x86_64) ${curl} ;; esac`,
    `case "$(uname -m)" in aarch64) : ;;& x86_64) : ;; a*) ${curl} ;; esac`,
    `if [ "$(uname -m)" = arm64 ]; then ${arm}; else ${curl}; fi`,
    `if [ "$(uname -m)" != x86_64 ]; then ${curl}; else ${arm}; fi`,
    `if ! [ "$(uname -m)" = x86_64 ]; then ${curl}; else ${arm}; fi`,
    `if ${curl}; then echo ok; fi`,
    `if [ "$(uname -m)" = x86_64 ]; then echo x86; elif ${wget}; then echo ok; fi`,
    `if [[ "$RUNNER_ARCH" == ARM64 && -n "$TOKEN" ]]; then ${arm}; else ${curl}; fi`,
    `if [ "$(uname -m)" = aarch64 -a -n "$TOKEN" ]; then ${arm}; else ${curl}; fi`,
    `if [[ "$RUNNER_ARCH" == *ARM* ]]; then ${arm}; else ${curl}; fi`,
    `if [[ "$RUNNER_ARCH" == "$WANTED" ]]; then ${arm}; else ${curl}; fi`,
    `if [ '$(uname -m)' = aarch64 ]; then ${arm}; else ${curl}; fi`,
    `arch=ARM64; if [[ "$RUNNER_ARCH" == "\${arch:=amd64}" ]]; then ${arm}; else ${curl}; fi`,
    { if: "runner.arch == 'X64' || github.event_name == 'push'", run: docker },
    { if: "!(runner.arch == 'X64')", run: docker },
    {
      env: { ARCH: "$(uname -m)" },
      run: `if test "$ARCH" = aarch64; then ${arm}; else ${curl}; fi`,
    },
  ]);

  checkSteps([
    { run: switched },
    { run: `if [ "$(dpkg --print-architecture)" = amd64 ]; then ${wget}; else ${arm}; fi` },
    { run: `arch=$(uname -m)\ncase "$arch" in x86_64) ${curl} ;; aarch64) ${arm} ;; esac` },
    { run: `case "$(uname -m)" in aarch64) ${arm} ;; a*) ${curl} ;; esac` },
    { run: `case "$(uname -m)" in "aarch"*) ${arm} ;; *) ${curl} ;; esac` },
    {
      run: `case "$(uname -m)" in aarch64) url=https://example.org/ ;& x86_64) url+=tool-arm64 ;; esac\ncurl "$url"`,
    },
    {
      run: `case "$(uname -m)" in aarch64) url=${armUrl} ;;& x86_64) ${curl} ;; esac\ncurl "$url"`,
    },
    { run: `if [ "$(uname -m)" = aarch64 ]; then ${arm}; elif ${curl}; then echo x86; fi` },
    {
      run: `if [ -f override ]; then echo override; elif [ "$(uname -m)" = x86_64 ]; then ${curl}; else ${arm}; fi`,
    },
    { run: `if [ "$(uname -m)" != aarch64 ]; then ${curl}; else ${arm}; fi` },
    { run: `if ! [ "$(uname -m)" = aarch64 ]; then ${curl}; else ${arm}; fi` },
    { run: `if [[ ! "$(uname -m)" == aarch64 ]]; then ${curl}; else ${arm}; fi` },
    { run: `if test "$(arch)" = aarch64; then ${arm}; else ${curl}; fi` },
    { run: `if test "$(uname -m)" = "\${arch:-"aarch64"}"; then ${arm}; else ${curl}; fi` },
    { run: `[ "$(uname -m)" = x86_64 ] && ${curl}\n[ "$(uname -m)" != x86_64 ] || ${curl}` },
    {
      run: `if [ "\${{ runner.arch }}" = ARM64 ]; then ${arm}; else ${curl}; fi`,
      env: { RUNNER_ARCH: "amd64" },
    },
    {
      run: `if test "$ARCH" = ARM64; then ${arm}; else ${curl}; fi`,
      env: { ARCH: "${{ runner.arch }}" },
    },
    { if: "success() && runner.arch == 'X64'", run: docker },
    {
      if: "${{ (github.event_name == 'push' || github.event_name == 'pull_request') && (runner.arch == 'X64') }}",
      run: docker,
    },
    ...[
      { probe: '"$(uname -m)"', x64: "x86_64", arm64: "aarch64" },
      { probe: '"${RUNNER_ARCH}"', x64: "X64", arm64: "ARM64" },
      { probe: '"$(dpkg --print-architecture)"', x64: "amd64", arm64: "arm64" },
    ].map(({ probe, x64, arm64 }) => ({
      run: `case ${probe} in\n  ${x64}) go_arch=amd64 ;;\n  ${arm64}) go_arch=arm64 ;;\n  *) exit 1 ;;\nesac\ncurl -fsSLO "https://example.org/gh_linux_\${go_arch}.tar.gz"`,
    })),
  ]);
});

await test("scalar tracking covers declarations, branching, quotes, scopes, loops, and AST visit budget", () => {
  const opts = { workflowEnv: { ARCH: "amd64", PLATFORM: "arm64", URL: x86Url } };
  assertRejected(
    [
      `export url=${x86Url}; curl "$url"`,
      `declare url=${x86Url}\ncurl "$url"`,
      `fetch() { local url=${x86Url}; local -p url; curl "$url"; }\nfetch`,
      `url=${armUrl}\nfetch() { url=${x86Url}; }\nfetch\ncurl "$url"`,
      'url=https://example.org/tool-\nurl+=amd64\ncurl "$url"',
      `if [ -f flag ]; then url=${x86Url}; else url=${otherUrl}; fi\nwget "$url"`,
      `if [ -f flag ]; then opt="-o"; else opt="${armUrl}"; fi; curl "$opt" ${x86Url}`,
      `if [ -f flag ]; then opt="--"; else opt="-s"; fi; curl "$opt" --output ${x86Url} ${armUrl}`,
      `if [ -f flag ]; then url=${otherUrl}; else url=${armUrl}; fi; curl --expand-url="$url"`,
      'if [ -f flag ]; then plat=linux/amd64; else plat=linux/arm64; fi; opt="--platform=$plat"; alias="$opt"; docker build "$alias" .',
      'if [ -f flag ]; then plat=linux/amd64; else plat=linux/arm64; fi; docker build --platform "$plat" .',
      `if [ -f flag ]; then out=a.tgz; else out=b.tgz; fi; curl -o"$out" ${x86Url}`,
      `url=${x86Url}\n(url=${armUrl})\ncurl "$url"`,
      `url=${x86Url}\necho "$(url=${armUrl}; printf %s "$url")"\ncurl "$url"`,
      `url=${x86Url}\n{ url=${armUrl}; printf %s "$url"; } | cat\ncurl "$url"`,
      `url=${x86Url}\ntest -f flag && url=${armUrl}\ncurl "$url"`,
      `url=${armUrl}\nfor _ in 1 2; do curl "$url"; url=${x86Url}; done`,
      `url=${armUrl}\nuntil test -f done; do curl "$url"; url=${x86Url}; done`,
      {
        env: { ARCH: "amd64" },
        run: "ARCH=arm64\ncurl 'https://example.org/tool-${{ env.ARCH }}'",
      },
      { env: { ARCH: "amd" }, run: "curl $'https://example.org/tool-${{ env.ARCH }}\\x36\\x34'" },
      'curl "https://example.org/tool-${{ env.ARCH }}"\necho "`printf %s \'\\$ literal\'`"',
      {
        env: { URL: "https://example.org/tool-${{ env.ARCH }}", ARCH: "arm64" },
        run: 'curl "$URL"',
      },
      { env: { ARCH: "" }, run: 'curl "https://example.org/tool-${ARCH:-amd64}"' },
      'curl "https://example.org/tool-${MISSING_ARCH-amd64}"',
    ],
    opts,
  );

  checkSteps(
    [
      { run: `url=${x86Url}\nurl=${otherUrl}\ncurl "$url"` },
      { run: `url=${otherUrl}\nurl=${x86Url} echo hi\ncurl "$url"` },
      {
        run: `url=${x86Url}\nif [ "$(uname -m)" = aarch64 ]; then url=${otherUrl}; else echo x86; fi\ncurl "$url"`,
      },
      {
        run: `url=${armUrl}\nfetch() { local url=${x86Url}; printf '%s\\n' "$url"; }\nfetch\ncurl "$url"`,
      },
      {
        run: `url=${armUrl}\nfetch() { declare url=${x86Url}; printf '%s\\n' "$url"; }\nfetch\ncurl "$url"`,
      },
      { run: `url=${x86Url}\nfetch() { typeset url; curl "\${url:-${armUrl}}"; }\nfetch` },
      { run: `url=${x86Url}/\nfetch() { local url+=${armUrl}; curl "$url"; }\nfetch` },
      {
        run: `if [ -f flag ]; then out=a.tgz; else out=b.tgz; fi; curl -o "$out" ${armUrl}; curl --output="$out" ${armUrl}; wget -O"$out" ${armUrl}`,
      },
      {
        run: `echo "it's ok"\n# don't confuse comment apostrophes\nif test '\${{ runner.arch }}' = ARM64; then ${arm}; else ${curl}; fi`,
      },
      {
        env: { URL: "https://example.org/tool-${{ env.PLATFORM }}", PLATFORM: "amd64" },
        run: 'curl "$URL"',
      },
      { env: { ARCH: "" }, run: 'curl "https://example.org/tool-${ARCH-amd64}"' },
      {
        env: { ARCH: "arm64" },
        run: "ARCH=amd64\ncurl 'https://example.org/tool-${{ env.ARCH }}'",
      },
      { run: `${"for _ in 1; do ".repeat(20)}x=1; printf '%s\\n' "$x"; ${"done; ".repeat(20)}` },
    ],
    opts,
  );

  const openLoops = Array.from({ length: 20 }, (_, i) => `v${i}=a; for _ in 1 2; do`).join(" ");
  const closeLoops = Array.from(
    { length: 20 },
    (_, i) => `v${19 - i}=b; printf '%s\\n' "$v${19 - i}"; done;`,
  ).join(" ");
  assert.throws(
    () => checkSteps([{ run: `${openLoops} :; ${closeLoops}` }]),
    /shell analysis exceeded 50000 AST visits/,
  );
});
