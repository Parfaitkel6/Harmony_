const Minio = require('minio');

// Initialize the MinIO client pointing to your local Docker container
const minioClient = new Minio.Client({
    endPoint: '127.0.0.1',
    port: 9000,
    useSSL: false,
    accessKey: 'minio_admin',
    secretKey: 'minio_password_123',
});

const bucketName = 'music-storage';

async function testMinio() {
    try {
        // Check if the bucket already exists
        const exists = await minioClient.bucketExists(bucketName);
        if (!exists) {
            // Create the bucket if it doesn't exist
            await minioClient.makeBucket(bucketName, 'us-east-1');
            console.log(`Bucket '${bucketName}' created successfully.`);
        } else {
            console.log(`Bucket '${bucketName}' already exists.`);
        }

        // List all buckets to verify connection
        const buckets = await minioClient.listBuckets();
        console.log('MinIO connected successfully! Available buckets:', buckets.map(b => b.name));
    } catch (err) {
        console.error('MinIO connection error:', err);
    }
}

testMinio();