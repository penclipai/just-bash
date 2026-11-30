import { describe, expect, it } from "vitest";
import { Bash } from "../../Bash.js";

const data = '{"items":[{"name":"a","n":1},{"name":"b,c","n":2}]}';

async function jq(filter: string): Promise<string> {
  const env = new Bash({ files: { "/d.json": data } });
  const r = await env.exec(`jq -r '${filter}' /d.json`);
  expect(r.stderr).toBe("");
  return r.stdout;
}

describe("jq format strings", () => {
  it("formats interpolations with @csv and @tsv", async () => {
    expect(await jq('.items[] | @csv "row: \\([.name, .n])"')).toBe(
      'row: "a",1\nrow: "b,c",2\n',
    );
    expect(await jq('.items[] | @tsv "\\([.name, .n])"')).toBe(
      "a\t1\nb,c\t2\n",
    );
  });

  it("formats strings and scalars with @base64, @uri, @sh, @json", async () => {
    expect(await jq('.items[0] | @base64 "x=\\(.name) n=\\(.n)"')).toBe(
      "x=YQ== n=MQ==\n",
    );
    expect(await jq('@uri "q=\\(.items[1].name)"')).toBe("q=b%2Cc\n");
    expect(await jq(`@sh "echo \\(.items[1].name)"`.replace(/'/g, ""))).toBe(
      "echo 'b,c'\n",
    );
    expect(await jq('@json "v=\\(.items[0])"')).toBe('v={"name":"a","n":1}\n');
  });

  it("keeps a plain format string literal unchanged", async () => {
    expect(await jq('@base64 "literal"')).toBe("literal\n");
  });
});

describe("jq @csv quoting", () => {
  it("quotes every string like jq (yq keeps minimal quoting)", async () => {
    const env = new Bash();
    const r = await env.exec(
      `jq -rn '[1,"a",null,true,"x\\"y"] | @csv'; echo '["a","b"]' | yq -o json '@csv'`,
    );
    expect(r.stdout).toBe('1,"a",,true,"x""y"\n"a,b"\n');
  });
});

// Expected outputs recorded from native jq 1.7 (`jq -nc '<filter>'`).
describe("jq @format on non-strings (jq 1.7 parity)", () => {
  const quote = (filter: string): string =>
    `'${filter.replace(/'/g, "'\\''")}'`;

  it("stringifies non-strings for @base64, @uri, @html, @text, @json", async () => {
    const env = new Bash();
    const cases: readonly [string, string][] = [
      ['{"a":"é"}|@base64', '"eyJhIjoiw6kifQ=="\n'],
      ["[1,2]|@base64", '"WzEsMl0="\n'],
      ["1|@base64", '"MQ=="\n'],
      ["null|@base64", '"bnVsbA=="\n'],
      ["true|@base64", '"dHJ1ZQ=="\n'],
      ["false|@base64", '"ZmFsc2U="\n'],
      ['{"a":1}|@uri', '"%7B%22a%22%3A1%7D"\n'],
      ["[1,2]|@uri", '"%5B1%2C2%5D"\n'],
      ["null|@uri", '"null"\n'],
      ['{"a":"é"}|@uri', '"%7B%22a%22%3A%22%C3%A9%22%7D"\n'],
      ['{"a":1}|@html', '"{&quot;a&quot;:1}"\n'],
      ["null|@html", '"null"\n'],
      [
        '{"k":"<a> & \'b\'"}|@html',
        '"{&quot;k&quot;:&quot;&lt;a&gt; &amp; &apos;b&apos;&quot;}"\n',
      ],
      ["[1,2]|@text", '"[1,2]"\n'],
      ["null|@text", '"null"\n'],
      ['{"a":[1]}|@text', '"{\\"a\\":[1]}"\n'],
      ['{"a":[1]}|@json', '"{\\"a\\":[1]}"\n'],
      ['"x"|@text', '"x"\n'],
      ['"x"|@json', '"\\"x\\""\n'],
    ];

    for (const [filter, expected] of cases) {
      const r = await env.exec(`jq -nc ${quote(filter)}`);
      expect(r.exitCode, filter).toBe(0);
      expect(r.stderr, filter).toBe("");
      expect(r.stdout, filter).toBe(expected);
    }
  });

  it("formats non-strings inside @format string interpolation", async () => {
    const env = new Bash();
    const cases: readonly [string, string][] = [
      ['@base64 "v=\\({"a":1})"', '"v=eyJhIjoxfQ=="\n'],
      ['@uri "q=\\([1,2])"', '"q=%5B1%2C2%5D"\n'],
      ['@html "\\(null)"', '"null"\n'],
      ['@text "\\({"a":[1]})"', '"{\\"a\\":[1]}"\n'],
      ['@text "a=\\(null) b=\\([1,2]) c=\\("x")"', '"a=null b=[1,2] c=x"\n'],
      ['@base64d "v=\\("aGVsbG8=")"', '"v=hello"\n'],
    ];

    for (const [filter, expected] of cases) {
      const r = await env.exec(`jq -nc ${quote(filter)}`);
      expect(r.exitCode, filter).toBe(0);
      expect(r.stderr, filter).toBe("");
      expect(r.stdout, filter).toBe(expected);
    }
  });

  it("matches native @base64d on valid, non-string, and invalid input", async () => {
    const env = new Bash();
    const validCases: readonly [string, string][] = [
      ['{"a":"é"}|@base64|@base64d', '"{\\"a\\":\\"é\\"}"\n'],
      ['"aGVsbG8="|@base64d', '"hello"\n'],
      ['"cWl4YmF6Cg"|@base64d', '"qixbaz\\n"\n'],
      ['"="|@base64d', '""\n'],
      ["1234|@base64d", '"\uFFFDm\uFFFD"\n'],
      ["true|@base64d", '"\uFFFD\uFFFD\uFFFD"\n'],
      [
        "try (1|@base64d) catch .",
        '"string (\\"1\\") trailing base64 byte found"\n',
      ],
      [
        "try (false|@base64d) catch .",
        '"string (\\"false\\") trailing base64 byte found"\n',
      ],
      [
        "try ([1,2]|@base64d) catch .",
        '"string (\\"[1,2]\\") is not valid base64 data"\n',
      ],
      [
        'try ({"a":1}|@base64d) catch .',
        '"string (\\"{\\\\\\"a\\\\\\":1}\\") is not valid base64 data"\n',
      ],
      [
        'try ("Not base64 data"|@base64d) catch .',
        '"string (\\"Not base64...) is not valid base64 data"\n',
      ],
      [
        'try ("QUJDa"|@base64d) catch .',
        '"string (\\"QUJDa\\") trailing base64 byte found"\n',
      ],
    ];

    for (const [filter, expected] of validCases) {
      const r = await env.exec(`jq -nc ${quote(filter)}`);
      expect(r.exitCode, filter).toBe(0);
      expect(r.stderr, filter).toBe("");
      expect(r.stdout, filter).toBe(expected);
    }

    const errorFilters = [
      "1|@base64d",
      "false|@base64d",
      "[1,2]|@base64d",
      '{"a":1}|@base64d',
      '"Not base64 data"|@base64d',
      '"QUJDa"|@base64d',
      '@base64d "v=\\(1)"',
    ];
    for (const filter of errorFilters) {
      const r = await env.exec(`jq -nc ${quote(filter)}`);
      expect(r.exitCode, filter).toBe(5);
      expect(r.stdout, filter).toBe("");
      expect(r.stderr.length, filter).toBeGreaterThan(0);
    }
  });

  it("handles null-prototype objects with prototype keys in @text", async () => {
    const env = new Bash();
    const r = await env.exec(
      `printf '{"__proto__":1,"constructor":2,"prototype":3,"hasOwnProperty":4,"toString":5,"valueOf":6}' | jq -c '@text'`,
    );
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe(
      '"{\\"__proto__\\":1,\\"constructor\\":2,\\"prototype\\":3,\\"hasOwnProperty\\":4,\\"toString\\":5,\\"valueOf\\":6}"\n',
    );
    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
    expect(({} as Record<string, unknown>).toString).toBe(
      Object.prototype.toString,
    );
  });
});
