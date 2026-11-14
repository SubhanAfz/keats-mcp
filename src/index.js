#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { readPage, startSessionRefresh } from './browser.js';
import { downloadFile } from './download.js';

const server = new McpServer({ name: 'keats-mcp', version: '0.1.0' });
const result = fn => async args => {
  try { return { content: [{ type: 'text', text: JSON.stringify(await fn(args), null, 2) }] }; }
  catch (error) { return { isError: true, content: [{ type: 'text', text: error.message }] }; }
};
const readOnly = { readOnlyHint: true, openWorldHint: true };
server.registerTool('list_courses', { description: 'Read the KEATS course overview and its course links.', annotations: readOnly }, result(() => readPage('/my/courses.php')));
server.registerTool('course', { description: 'Read a course page, including its sections, activities, materials and links. Use a course ID from list_courses.', inputSchema: { course_id: z.coerce.number().int().positive() }, annotations: readOnly }, result(({ course_id }) => readPage(`/course/view.php?id=${course_id}`)));
server.registerTool('deadlines', { description: 'Read upcoming calendar events and assignment deadlines visible on KEATS.', annotations: readOnly }, result(() => readPage('/calendar/view.php?view=upcoming')));
server.registerTool('read_page', { description: 'Read text and links from a KEATS page, such as an assignment or resource. Only KEATS URLs are supported.', inputSchema: { url: z.string() }, annotations: readOnly }, result(({ url }) => readPage(url)));
server.registerTool('download_file', { description: 'Download a file or directly hosted video from a KEATS link to the local downloads folder. Separate video platforms are not supported. Returns the local path.', inputSchema: { url: z.string() }, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true } }, result(({ url }) => downloadFile(url)));
await server.connect(new StdioServerTransport());
void startSessionRefresh().catch(() => {});
