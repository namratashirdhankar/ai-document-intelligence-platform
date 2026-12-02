import { readFile } from 'node:fs/promises';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
export function s3Storage({bucket=process.env.S3_BUCKET,region=process.env.AWS_REGION,client}={}){
  if(!bucket) return null;
  const s3=client||new S3Client({region});
  return {
    async put(id,filePath){
      const key=`documents/${id}`;
      await s3.send(new PutObjectCommand({Bucket:bucket,Key:key,Body:await readFile(filePath),ServerSideEncryption:'AES256'}));
      return key;
    },
    async get(key){const result=await s3.send(new GetObjectCommand({Bucket:bucket,Key:key}));return result.Body;}
  };
}
