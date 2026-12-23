/// <reference lib="webworker" />

import mitt from 'mitt'
import { extend, createRoot, ReconcilerRoot, Dpr, Size, RenderProps } from '@react-three/fiber'
import { DomEvent } from '@react-three/fiber/dist/declarations/src/core/events'
import { createPointerEvents } from './events'
import { handleKeyboardEvent } from './keyboard'
import { handlePointerLockEvent, handleMouseMovement } from './pointerlock'
import type { RendererType } from './gl/types'


// Worker global scope with shims for three.js
interface WorkerGlobalScopeWithShims extends DedicatedWorkerGlobalScope {
  window: unknown
  document: unknown
  Image: unknown
}

declare const self: WorkerGlobalScopeWithShims

// eslint-disable-next-line @typescript-eslint/no-explicit-any



export function render(children: React.ReactNode, renderer: RendererType = 'webgl') {
  let root: ReconcilerRoot<HTMLCanvasElement>
  let dpr: Dpr = [1, 2]
  let size: Size = { width: 0, height: 0, top: 0, left: 0 }
  // Configuration received with the init message. root.configure() applies the whole configuration
  // on every call and resets omitted props to their defaults (e.g. shadows → false), so every later
  // configure call re-passes it, as react-three-fiber's own Canvas does on every size change.
  let configuration: RenderProps<HTMLCanvasElement> = {}
  let initializing = false
  // The shimmed canvas every forwarded DOM event is dispatched to (see handleEvents)
  let eventTarget: OffscreenCanvas | undefined
  const emitter = mitt()

  const handleInit = async (payload: any) => {
    initializing = true
    const {
      props: rawProps,
      drawingSurface: canvas,
      width: rawWidth,
      top,
      left,
      height: rawHeight,
      pixelRatio,
    } = payload
    const { onCreated: userOnCreated, ...props } = rawProps || {}
    // gl, events and scene are created once in the worker; size and dpr are tracked separately
    configuration = { ...props }
    for (const key of ['gl', 'events', 'scene', 'size', 'dpr'] as const) delete configuration[key]

    // WebGPU requires integer dimensions, ensure they're at least 1
    const width = Math.max(1, Math.floor(rawWidth))
    const height = Math.max(1, Math.floor(rawHeight))

    try {
      // Unmount root if already mounted
      if (root) {
        root.unmount()
      }

      // Shim the canvas into a fake window/document
      Object.assign(canvas, {
        pageXOffset: left,
        pageYOffset: top,
        clientLeft: left,
        clientTop: top,
        clientWidth: width,
        clientHeight: height,
        style: { touchAction: 'none' },
        ownerDocument: canvas,
        documentElement: canvas,
        getBoundingClientRect() {
          return size
        },
        setAttribute() {},
        setPointerCapture() {},
        releasePointerCapture() {},
        addEventListener(event: string, callback: () => void) {
          emitter.on(event, callback)
        },
        removeEventListener(event: string, callback: () => void) {
          emitter.off(event, callback)
        },
      })
      eventTarget = canvas
      // Set canvas dimensions before creating WebGPU context
      canvas.width = width * Math.min(Math.max(1, pixelRatio), 2)
      canvas.height = height * Math.min(Math.max(1, pixelRatio), 2)

      // Configure root (await for async gl factory support, e.g. WebGPU)
      const { createRenderer, THREE } = renderer === 'webgpu' ? await import('./gl/webgpu') : await import('./gl/webgl')

      // Create react-three-fiber root
      root = createRoot(canvas)

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      extend(THREE as any)

      // Shim ImageLoader for worker environment
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore
      THREE.ImageLoader.prototype.load = function (
        url: string,
        onLoad: (img: ImageBitmap) => void,
        onProgress: () => void,
        onError: (e: Error) => void
      ) {
        if (this.path !== undefined) url = this.path + url
        url = this.manager.resolveURL(url)
        const scope = this
        const cached = THREE.Cache.get(url)

        if (cached !== undefined) {
          scope.manager.itemStart(url)
          if (onLoad) onLoad(cached)
          scope.manager.itemEnd(url)
          return cached
        }

        fetch(url)
          .then((res) => res.blob())
          .then((res) => createImageBitmap(res, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }))
          .then((bitmap) => {
            THREE.Cache.add(url, bitmap)
            if (onLoad) onLoad(bitmap)
            scope.manager.itemEnd(url)
          })
          .catch(onError)
        return {}
      }

      await root.configure({
        ...(renderer === 'webgpu' ? { gl: () => createRenderer(canvas, props.gl) } : {}),
        events: createPointerEvents(emitter),
        size: (size = { width, height, top, left }),
        dpr: (dpr = Math.min(Math.max(1, pixelRatio), 2)),
        ...props,
        onCreated: (state) => {
          // console.log('render.ts: renderer =', state.gl.constructor.name)

          if (props.eventPrefix) {
            state.setEvents({
              compute: (event, state) => {
                const x = event[(props.eventPrefix + 'X') as keyof DomEvent] as number
                const y = event[(props.eventPrefix + 'Y') as keyof DomEvent] as number
                state.pointer.set((x / state.size.width) * 2 - 1, -(y / state.size.height) * 2 + 1)
                state.raycaster.setFromCamera(state.pointer, state.camera)
              },
            })
          }

          userOnCreated?.(state)
        },
      })

      // Render children once
      await root.render(children)
    } catch (e: any) {
      postMessage({ type: 'error', payload: e?.message, stack: e?.stack })
    }

    initializing = false

    // Shim window to the canvas from here on
    self.window = canvas
  }

  const handleResize = ({ width, height, top, left }: Size) => {
    if (!root || initializing) return
    root.configure({ ...configuration, size: (size = { width, height, top, left }), dpr })
  }

  const handleEvents = (payload: any) => {
    const { eventName } = payload

    // Keyboard events
    if (eventName === 'keydown' || eventName === 'keyup' || eventName === 'blur') {
      handleKeyboardEvent(payload)
      return
    }

    // Pointer lock events
    if (eventName === 'pointerlockchange' || eventName === 'pointerlockerror') {
      handlePointerLockEvent(payload)
      return
    }

    // Accumulate mouse movement for pointer lock
    if (eventName === 'pointermove' && payload.movementX !== undefined) {
      handleMouseMovement(payload.movementX, payload.movementY)
    }

    // Emit to r3f event system. A DOM event carries its target, and r3f calls event.target.setPointerCapture()
    // when a scene object captures the pointer; the target cannot be posted to the worker, so the shimmed
    // canvas (its capture methods are no-ops, the main thread already captures the pointer) stands in for it.
    emitter.emit(eventName, { ...payload, target: eventTarget, preventDefault() {}, stopPropagation() {} })
  }

  const handleProps = (payload: any) => {
    // Only dpr is updated after init. The configuration received with init is re-passed with it,
    // because omitted props would be reset to their defaults. gl is never re-passed: for WebGPU,
    // passing a renderer config again would make r3f try to create a WebGLRenderer.
    if (!root || initializing) return
    if (payload.dpr) {
      dpr = payload.dpr
      root.configure({ ...configuration, size, dpr })
    }
  }

  const handlerMap = {
    resize: handleResize,
    init: handleInit,
    dom_events: handleEvents,
    props: handleProps,
  }

  self.onmessage = (event) => {
    const { type, payload } = event.data
    const handler = handlerMap[type as keyof typeof handlerMap]
    if (handler) handler(payload)
  }

  // Shims for web offscreen canvas
  // @ts-ignore
  self.window = {}
  // @ts-ignore
  self.document = {}
  // @ts-ignore
  self.Image = class {
    height = 1
    width = 1
    set onload(callback: any) {
      callback(true)
    }
  }
}
