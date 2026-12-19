import { executeApprovedTask } from '../application/execute-task.mjs';
import { demoFiles, demoCommand } from './date-demo.mjs';

const defaultImage = 'node@sha256:50c8e8ca1d27439048670df5883f32d57cf81cff6233222c893fd0d9884cbd81';

export async function executeDateDemo(options) {
  const env = options.env ?? process.env;
  return executeApprovedTask({ ...options, demo: true, plan: {
    provider: 'deepseek-responses',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    model: env.CCCP_CODING_MODEL?.trim() || 'deepseek-flash',
    reviewModel: env.CCCP_DEEPSEEK_MODEL?.trim() || 'deepseek-flash',
    image: env.CCCP_DOCKER_IMAGE || defaultImage,
    context: env.CCCP_DOCKER_CONTEXT,
    applyRuntime: 'node',
    writablePaths: [...demoFiles],
    readPaths: [...demoFiles],
    verification: [{ id: 'date', cwd: '.', argv: demoCommand, paths: [...demoFiles],
      containerArgv: ['/usr/local/bin/node', '--test', '/workspace/tests/checks.mjs'] }],
    missing: [],
  } });
}
