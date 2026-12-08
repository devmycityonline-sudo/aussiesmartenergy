import '../config/env.js';
import { testGatewayConnection } from '../services/anzWorldlineService.js';

const run = async () => {
    try {
        const result = await testGatewayConnection();
        console.log('ANZ Worldline TestConnection Result:', JSON.stringify(result, null, 2));
        if (!result.ok) {
            process.exitCode = 1;
        }
    } catch (err) {
        console.error('❌ ANZ Worldline TestConnection Error:', err?.message || err);
        process.exitCode = 1;
    }
};

run();
