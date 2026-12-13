import { DatabaseError } from 'pg';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { describeError } from './errorDescription.js';

/**
 * This module exists to make a production 500 diagnosable, and it has two failure modes that pull
 * against each other: saying too little (the defect it fixes) and saying too much (the reason the
 * defect existed). Both directions are tested, and the "too much" half is the one worth reading --
 * a leak here puts a writer's screenplay, or somebody's email address, into a log line.
 */

/** A `pg` error as the driver actually builds one: constructed, then fields assigned on top. */
function postgresError(fields: Record<string, string>): DatabaseError {
  const error = new DatabaseError(fields.message ?? 'some failure', 0, 'error');
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'message') continue;
    Object.assign(error, { [key]: value });
  }
  return error;
}

describe('describeError', () => {
  describe('what it now says that it used to not', () => {
    it('names a deadlock by its SQLSTATE, which is the whole diagnosis', () => {
      // 40P01 is a deadlock -- this project has already had one
      // (`progress/revision-lock-deadlock.md`). Before this module every one of these errors
      // logged the class name `error` and nothing else.
      const described = describeError(
        postgresError({
          code: '40P01',
          constraint: '',
          message: 'deadlock detected',
          routine: 'DeadLockReport',
          severity: 'ERROR',
        }),
      );
      expect(described.code).toBe('40P01');
      expect(described.severity).toBe('ERROR');
      expect(described.routine).toBe('DeadLockReport');
      expect(described.message).toBe('deadlock detected');
    });

    it('names the table and constraint for a violation', () => {
      const described = describeError(
        postgresError({
          code: '23505',
          constraint: 'user_email_unique',
          schema: 'public',
          table: 'user',
        }),
      );
      expect(described).toMatchObject({
        code: '23505',
        constraint: 'user_email_unique',
        schema: 'public',
        table: 'user',
      });
    });

    it("carries a Node system error's code, which identifies an unreachable database", () => {
      const error = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
        code: 'ECONNREFUSED',
      });
      expect(describeError(error)).toMatchObject({
        code: 'ECONNREFUSED',
        name: 'Error',
      });
    });

    it('carries the stack, so an unexpected throw names its own call site', () => {
      const described = describeError(new TypeError('Cannot read properties of undefined'));
      expect(described.name).toBe('TypeError');
      expect(described.stack).toContain('errorDescription.test.ts');
      // The first stack line repeats `Name: message`, which are their own fields -- and for an
      // input-echoing class would reintroduce exactly what was dropped.
      expect(described.stack).not.toContain('TypeError: Cannot read');
    });

    it('describes one level of cause, where a rethrow keeps the real reason', () => {
      const described = describeError(
        new Error('Could not load the screenplay', {
          cause: postgresError({ code: '57014', message: 'canceling statement due to timeout' }),
        }),
      );
      expect(described.cause).toMatchObject({ code: '57014' });
    });

    it('stops at one level of cause, so a chain cannot grow the log line without bound', () => {
      const described = describeError(
        new Error('outer', { cause: new Error('middle', { cause: new Error('inner') }) }),
      );
      expect(described.cause?.message).toBe('middle');
      expect(described.cause?.cause).toBeUndefined();
    });
  });

  describe('what it refuses to say', () => {
    it("omits pg's detail, which interpolates the offending row values", () => {
      // The exact leak this guards: a unique violation on email puts the address in `detail`.
      const described = describeError(
        postgresError({
          code: '23505',
          constraint: 'user_email_unique',
          detail: 'Key (email)=(writer@example.com) already exists.',
          table: 'user',
        }),
      );
      expect(JSON.stringify(described)).not.toContain('writer@example.com');
      expect(described).not.toHaveProperty('detail');
    });

    it('omits hint, where and internalQuery, which can quote values or SQL', () => {
      const described = describeError(
        postgresError({
          code: '22P02',
          hint: 'Perhaps you meant the value "secret-token".',
          internalQuery: 'SELECT * FROM screenplays WHERE body = $1',
          where: 'PL/pgSQL function do_thing(text) line 4 at SQL statement',
        }),
      );
      const serialized = JSON.stringify(described);
      expect(serialized).not.toContain('secret-token');
      expect(serialized).not.toContain('SELECT');
      expect(serialized).not.toContain('PL/pgSQL');
    });

    it("omits a ZodError's message, which dumps the values that failed validation", () => {
      // A screenplay failing validation would otherwise put its text in the log.
      const schema = z.object({ text: z.string().max(3) });
      const result = schema.safeParse({ text: 'INT. A WRITER’S PRIVATE SCENE - NIGHT' });
      const described = describeError(result.success ? new Error('unreachable') : result.error);
      expect(described.name).toBe('ZodError');
      expect(described.message).toBeUndefined();
      expect(JSON.stringify(described)).not.toContain('PRIVATE SCENE');
    });

    it('does not hand a withheld ZodError message back through the stack', async () => {
      /*
       * **The leak this guards, found by reading a real log line rather than by a test.** A
       * `ZodError`'s message is a multi-line JSON dump of every issue. The stack begins with
       * `Name: message` and then its frames, so the earlier implementation skipped the first line
       * -- which for a single-line message is equivalent, and for this one left the rest of the
       * JSON sitting in `stack`. The message was correctly withheld for the class and then returned
       * through the next field along.
       *
       * A custom refinement message is the case that makes it concrete: those interpolate freely,
       * so a writer's own text can be inside the issue. Zod's *built-in* issues do not embed the
       * offending value, which is why the existing ZodError test passed throughout.
       */
      const secret = 'PRIVATE-SCENE-TEXT';
      const schema = z.object({
        line: z.string().refine((value) => value.length < 3, { message: `bad value: ${secret}` }),
      });
      const result = schema.safeParse({ line: secret });
      const described = describeError(result.success ? new Error('unreachable') : result.error);

      expect(described.name).toBe('ZodError');
      expect(described.message).toBeUndefined();
      expect(JSON.stringify(described)).not.toContain(secret);
    });

    it('reports no stack at all rather than a stack containing no frames', () => {
      // The other half of selecting frames instead of skipping a header: a value whose stack is
      // only a message head must yield `undefined`, not a `stack` field holding that message.
      const error = new Error('something');
      error.stack = 'Error: something\nwith a second line of message and no frames';
      expect(describeError(error).stack).toBeUndefined();
    });

    it("omits a SyntaxError's message, which quotes the malformed input", () => {
      let thrown: unknown;
      try {
        JSON.parse('{"secret":"do-not-log-me",}');
      } catch (error) {
        thrown = error;
      }
      const described = describeError(thrown);
      expect(described.name).toBe('SyntaxError');
      expect(described.message).toBeUndefined();
      expect(JSON.stringify(described)).not.toContain('do-not-log-me');
    });

    it('omits the message of every Stripe class, which can echo request content', () => {
      // `StripeSignatureVerificationError` carries the raw header and payload it failed to verify.
      const error = Object.assign(new Error('No signature found with expected scheme; payload=…'), {
        name: 'StripeSignatureVerificationError',
      });
      const described = describeError(error);
      expect(described.name).toBe('StripeSignatureVerificationError');
      expect(described.message).toBeUndefined();
    });

    it('covers a Stripe error class this code has never heard of', () => {
      // Matched by prefix, so an SDK upgrade cannot introduce an unlisted leaking class.
      const error = Object.assign(new Error('something with request content in it'), {
        name: 'StripeSomeFutureError',
      });
      expect(describeError(error).message).toBeUndefined();
    });

    it('withholds the message when the call site asks, whatever the class', () => {
      /*
       * For a call site that handed somebody's contact details to an external service -- a mail
       * provider above all. `Resend is down: could not deliver to writer@example.com` is a plain
       * `Error`, so no class-based rule can see it coming; only the call site knows.
       */
      const described = describeError(new Error('could not deliver to writer@example.com'), {
        withholdMessage: true,
      });
      expect(described.message).toBeUndefined();
      // The rest still comes through, so the failure is still identifiable.
      expect(described.name).toBe('Error');
      expect(described.stack).toBeDefined();
    });

    it('withholds a cause’s message too, not just the outer one', () => {
      const described = describeError(
        new Error('send failed', { cause: new Error('rejected recipient writer@example.com') }),
        { withholdMessage: true },
      );
      expect(JSON.stringify(described)).not.toContain('writer@example.com');
    });

    describe('credential shapes, scrubbed out of whatever message it was given', () => {
      /*
       * Including `message` at all reverses an earlier deliberate decision, and `app.test.ts` had
       * encoded the concern behind it: a thrown message must not leak a connection string. These
       * are the shapes that are genuinely secret, each asserted on a realistic value.
       *
       * **The `sk_live_` fixtures carry a deliberately short, obviously fake suffix.** The
       * pre-commit hook rejects a live-key prefix followed by eight or more characters of
       * key-like material, which is what a real credential looks like -- and a fixture long
       * enough to look real is exactly the false positive that hook's own comment describes. The
       * scrubber's pattern needs only one character after the prefix, so a seven-character
       * placeholder exercises the identical branch, `live` included, without staging something
       * indistinguishable from a credential. Do not lengthen it.
       */
      it.each([
        [
          'a Postgres URL with a password',
          'connect failed: postgres://app:s3cr3t@db.internal:5432/finaler',
          's3cr3t',
        ],
        ['a Stripe live secret key', 'Stripe rejected sk_live_FAKE123', 'sk_live_FAKE123'],
        ['a Stripe webhook secret', 'secret mismatch for whsec_AbCdEf123456', 'whsec_AbCdEf123456'],
        ['a bearer token', 'upstream said: Bearer abc123.def456-ghi', 'abc123.def456-ghi'],
        ['a JWT', 'bad token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig', 'eyJhbGciOiJIUzI1NiJ9'],
      ])('redacts %s', (_label, message, secret) => {
        const described = describeError(new Error(message));
        expect(described.message).not.toContain(secret);
        expect(described.message).toContain('[redacted]');
      });

      it('redacts before truncating, so a cut cannot leave the front of a secret behind', () => {
        // The ordering bug this guards: truncate first and the key's prefix survives past the
        // point where the pattern would still match it.
        const described = describeError(new Error(`${'padding '.repeat(36)}sk_live_FAKE123`));
        expect(described.message).not.toContain('sk_live_');
      });

      it('scrubs the stack as well as the message', () => {
        const error = new Error('plain');
        error.stack = 'Error: plain\n    at connect (postgres://app:s3cr3t@db:5432/x:1:1)';
        expect(describeError(error).stack).not.toContain('s3cr3t');
      });

      it('leaves an ordinary message untouched', () => {
        // A scrubber that mangles normal text would make every log line suspect.
        const described = describeError(new Error('deadlock detected on screenplays'));
        expect(described.message).toBe('deadlock detected on screenplays');
      });
    });

    it('reports the type of a thrown non-Error without repeating its value', () => {
      // `throw 'a string'` is legal, and that string could be anything, content included.
      const described = describeError('a screenplay line that was thrown somehow');
      expect(described.name).toBe('NonError(string)');
      expect(JSON.stringify(described)).not.toContain('screenplay line');
    });

    it('bounds the message, so no single field can carry a document', () => {
      const described = describeError(new Error('x'.repeat(5000)));
      expect(described.message!.length).toBeLessThanOrEqual(301);
    });

    it('bounds the stack, so framework frames cannot dominate the line', () => {
      const error = new Error('deep');
      error.stack = [
        'Error: deep',
        ...Array.from({ length: 60 }, (_u, i) => `    at frame${i}`),
      ].join('\n');
      expect(describeError(error).stack!.split(' | ')).toHaveLength(8);
    });

    it('bounds a pg field, which is read off whatever object was thrown', () => {
      /*
       * A real Postgres identifier cannot exceed 63 bytes, so this will not come from the driver.
       * The cap is there because these fields are read off an *arbitrary* thrown object -- any
       * library is free to set `.table` to anything -- and a bound that only holds while the error
       * came from the expected source is not a bound. A mutation check found this uncovered.
       */
      const error = Object.assign(new Error('odd'), { table: 'x'.repeat(5000) });
      expect(describeError(error).table!.length).toBeLessThanOrEqual(121);
    });

    it('ignores a non-string code rather than letting a structure into the line', () => {
      const error = Object.assign(new Error('odd'), { code: { nested: 'object' } });
      expect(describeError(error)).not.toHaveProperty('code');
    });

    it('ignores a non-string pg field for the same reason', () => {
      const error = Object.assign(new Error('odd'), { table: { nested: 'object' } });
      expect(describeError(error)).not.toHaveProperty('table');
    });
  });
});
