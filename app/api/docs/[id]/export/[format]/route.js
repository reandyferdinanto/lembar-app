import path from 'node:path';
import { core } from '@/src/server/load';
import { route, authUser, attachment } from '@/src/server/http';


const FORMATS = ['docx', 'xlsx', 'csv', 'txt', 'pdf'];
const LAYOUTS = ['editable', 'original', 'positioned'];
const GEOMETRIC = ['docx', 'xlsx', 'pdf'];

export const GET = route(async (request, { params }) => {
  const user = authUser(request);
  const { id, format } = await params;
  const doc = core.requireDoc(id, user.id);

  const query = new URL(request.url).searchParams;
  const explicitLayout = query.has('layout');
  const layout = query.get('layout') ?? 'editable';

  // `layout` hanya berlaku untuk Word/Excel/PDF; format lain memakai jalur teks.
  if (!LAYOUTS.includes(layout) || (explicitLayout && !GEOMETRIC.includes(format)) || (layout === 'original' && format !== 'docx')) {
    throw core.fail('Pilihan tata letak tidak tersedia untuk format ini.');
  }

  const visual = layout === 'original' || layout === 'positioned';
  const allowedStatus = ['review', 'approved', ...(visual ? ['failed'] : [])];
  if (!FORMATS.includes(format) || !allowedStatus.includes(doc.status)) throw core.fail('Ekspor belum tersedia.');

  // Pilihan font saat unduh: "original" (ikuti tiap baris) atau satu font aman
  // untuk seluruh dokumen. Nilai lain diabaikan supaya ekspor tetap deterministik.
  const requested = query.get('font');
  const font = requested === 'original' || core.engine.safeFonts.includes(requested) ? requested : 'original';

  const bytes = await core.engine.exportFile(doc, format, layout, { font });
  const suffix = layout === 'positioned'
    ? format === 'pdf' ? ' - hasil edit' : ' - tata letak editable'
    : visual ? ' - format asli' : '';
  const name = path.parse(doc.name).name + suffix + '.' + format;

  return attachment(Buffer.from(bytes), name);
});
