export class JSZip {
  async loadAsync(): Promise<never> {
    throw new Error('JSZip disabled; pre-extract .mxl via mxlArchive');
  }
}

export default JSZip;
