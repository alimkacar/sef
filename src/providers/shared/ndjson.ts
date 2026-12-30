import { StringDecoder } from 'node:string_decoder';

/** Bayt parçalarını satırlara böler; parça sınırında bölünen UTF-8 karakterleri korur. */
export class LineSplitter {
  private readonly decoder = new StringDecoder('utf8');
  private rest = '';

  push(chunk: Buffer): string[] {
    const text = this.decoder.write(chunk);
    this.rest += text;
    if (!text.includes('\n')) return [];
    const lines = this.rest.split('\n');
    this.rest = lines.pop()!;
    return lines.map((l) => l.replace(/\r$/, ''));
  }

  end(): string[] {
    const tail = this.rest + this.decoder.end();
    this.rest = '';
    return tail ? [tail] : [];
  }
}

/** Bozuk veya nesne olmayan satır için undefined; asla atmaz. */
export function parseJsonObject(line: string): Record<string, any> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : undefined;
  } catch {
    return undefined;
  }
}
