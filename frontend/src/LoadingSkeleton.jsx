import React from 'react';
import './loading-skeleton.css';
export function LoadingSkeleton({rows=5,label='Loading your academic workspace'}){
 return <div className="loading-skeleton" role="status" aria-label={label} aria-busy="true"><span className="loading-skeleton__label">{label}…</span>{Array.from({length:rows},(_,i)=><div className="loading-skeleton__row" aria-hidden="true" key={i}/>)}</div>;
}
