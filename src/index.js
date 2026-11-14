#!/usr/bin/env node
import path from 'node:path';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { readPage, listCourses, startSessionRefresh } from './http.js';
import { downloadFile } from './download.js';
import { createShare, readSharedResource, resourceLimit } from './shares.js';

const server = new McpServer({ name: 'keats-mcp', version: '0.1.0' });
const result = fn => async args => {
  try { return { content: [{ type: 'text', text: JSON.stringify(await fn(args), null, 2) }] }; }
  catch (error) { return { isError: true, content: [{ type: 'text', text: error.message }] }; }
};
const readOnly = { readOnlyHint: true, openWorldHint: true };
server.registerTool('list_courses', { description: 'Read the KEATS course overview and its course links.', annotations: readOnly }, result(() => listCourses()));
server.registerTool('course', { description: 'Read a course page, including its sections, activities, materials and links. Use a course ID from list_courses.', inputSchema: { course_id: z.coerce.number().int().positive() }, annotations: readOnly }, result(({ course_id }) => readPage(`/course/view.php?id=${course_id}`)));
server.registerTool('deadlines', { description: 'Read upcoming calendar events and assignment deadlines visible on KEATS.', annotations: readOnly }, result(() => readPage('/calendar/view.php?view=upcoming')));
server.registerTool('read_page', { description: 'Read text and links from a KEATS page, such as an assignment or resource. Only KEATS URLs are supported.', inputSchema: { url: z.string() }, annotations: readOnly }, result(({ url }) => readPage(url)));
server.registerResource('download', new ResourceTemplate('keats://download/{id}', { list: undefined }), { description: 'A temporary KEATS download. Available for five minutes and limited to 10 MiB.' }, async (uri, { id }) => ({ contents: [{ uri: uri.href, ...await readSharedResource(id) }] }));
server.registerTool('download_file', { description: 'Download a KEATS file, direct video, or Kaltura recording linked from a KEATS course. Videos are transcribed with OpenAI when configured. Returns local paths, transcription errors, and, when configured, a temporary download link.', inputSchema: { url: z.string() }, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true } }, async ({ url }) => { try { const file = await downloadFile(url); const share = await createShare(file); const content = [{ type: 'text', text: JSON.stringify({ ...file, download: share }, null, 2) }]; if (file.bytes <= resourceLimit) content.push({ type: 'resource_link', uri: share.resourceUri, name: path.basename(file.path).replace(/^[0-9a-f-]{36}-/i, ''), mimeType: (file.contentType || 'application/octet-stream').split(';')[0], size: file.bytes }); return { content }; } catch (error) { return { isError: true, content: [{ type: 'text', text: error.message }] }; } });
await server.connect(new StdioServerTransport());
void startSessionRefresh().catch(() => {});
