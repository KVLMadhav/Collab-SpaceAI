// The test suite refuses to run against a database whose name does not end in "_test".
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://collab:collab_local_dev@localhost:5432/collab_space_test';
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15';

if (!/_test(\?|$)/.test(new URL(TEST_DATABASE_URL).pathname + new URL(TEST_DATABASE_URL).search)) {
  throw new Error('TEST_DATABASE_URL must point at a database whose name ends in _test');
}
