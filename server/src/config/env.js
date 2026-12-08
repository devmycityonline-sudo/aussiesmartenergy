import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';

const isRenderRuntime = Boolean(
    process.env.RENDER ||
    process.env.RENDER_SERVICE_ID ||
    process.env.RENDER_INSTANCE_ID
);

// In local development, load server/.env.local first (if present) without committing local overrides.
if (!isRenderRuntime) {
    const localServerEnv = path.join(process.cwd(), 'server', '.env.local');
    const localCwdEnv = path.join(process.cwd(), '.env.local');
    if (fs.existsSync(localServerEnv)) dotenv.config({ path: localServerEnv });
    if (fs.existsSync(localCwdEnv)) dotenv.config({ path: localCwdEnv });
}

// Load .env before any other module imports execute
dotenv.config({ path: path.join(process.cwd(), 'server', '.env') });
dotenv.config({ path: path.join(process.cwd(), '.env') });
dotenv.config();

export default process.env;
