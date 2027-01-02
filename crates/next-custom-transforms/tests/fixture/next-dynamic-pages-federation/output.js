import { __turbopack_module_id__ as id } from "catalog/component" with {
    "turbopack-transition": "next-dynamic-client",
    "turbopack-chunking-type": "none"
};
import { __turbopack_module_id__ as id1 } from "./default" with {
    "turbopack-transition": "next-dynamic-client",
    "turbopack-chunking-type": "none"
};
import { __turbopack_module_id__ as id2 } from "./ssr" with {
    "turbopack-transition": "next-dynamic-client",
    "turbopack-chunking-type": "none"
};
import { __turbopack_module_id__ as id3 } from "./unknown" with {
    "turbopack-transition": "next-dynamic-client",
    "turbopack-chunking-type": "none"
};
import dynamic from 'next/dynamic';
import { runtimeOptions } from './options';
export const Browser = dynamic(async ()=>{}, {
    loadableGenerated: {
        modules: [
            id
        ]
    },
    ssr: false
});
export const Default = dynamic(()=>import('./default', {
        with: {
            "turbopack-transition": "next-dynamic"
        }
    }), {
    loadableGenerated: {
        modules: [
            id1
        ]
    }
});
export const Explicit = dynamic(()=>import('./ssr', {
        with: {
            "turbopack-transition": "next-dynamic"
        }
    }), {
    loadableGenerated: {
        modules: [
            id2
        ]
    },
    ssr: true
});
export const Unknown = dynamic(()=>import('./unknown', {
        with: {
            "turbopack-transition": "next-dynamic"
        }
    }), {
    loadableGenerated: {
        modules: [
            id3
        ]
    },
    ssr: false,
    ...runtimeOptions
});
