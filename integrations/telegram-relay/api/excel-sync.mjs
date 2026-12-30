import { relayExcel } from './excel-january.mjs';

export default function handler(req, res) {
  return relayExcel(req, res, '/api/excel-sync');
}
